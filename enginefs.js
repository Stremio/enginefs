var querystring = require("querystring");
var os = require("os");
var events = require("events");
var path = require("path");
var fs = require("fs");
var fetch = require("node-fetch");

var connect = require("connect");
var rangeParser = require("range-parser");
var contentDisposition = require("content-disposition");
var bodyParser = require("body-parser");
var Router = require("router");

var mime = require("mime");
var pump = require("pump");

var PeerSearch = require("peer-search");
var parseTorrentFile = require('parse-torrent-file')

var EngineFS =  new events.EventEmitter();

var Counter = require("./lib/refcounter");

var GuessFileIdx = require("./lib/guessFileIdx")

var spoofedPeerId = require("./lib/spoofPeerId")

var safeStatelessRegex = require('safe-stateless-regex')

var IH_REGEX = /^[0-9A-Fa-f]{40}$/;

// gives the same fields url.parse(reqUrl, true) gave for a request path, without the
// deprecated parser (DEP0169); req.query keeps repeated keys as arrays, e.g. ?tr=a&tr=b
function parseRequestUrl(reqUrl)
{
    var hashIdx = reqUrl.indexOf("#");
    var withoutHash = hashIdx === -1 ? reqUrl : reqUrl.slice(0, hashIdx);
    var queryIdx = withoutHash.indexOf("?");
    var pathname = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
    var search = queryIdx === -1 ? null : withoutHash.slice(queryIdx);
    return {
        protocol: null, slashes: null, auth: null, host: null, port: null, hostname: null,
        hash: hashIdx === -1 ? null : reqUrl.slice(hashIdx),
        search: search,
        query: querystring.parse(search ? search.slice(1) : ""),
        pathname: pathname,
        path: pathname + (search || ""),
        href: reqUrl
    };
}

// fileMustInclude entries are either "/pattern/flags" or plain patterns; they come from
// requests, so invalid ones are dropped instead of throwing inside engine callbacks
function parseFileMustInclude(list)
{
    var isRegex = /^\/(.*)\/(.*)$/
    return (list || []).map(function(el) {
        if (el instanceof RegExp) return el
        var parts = isRegex.exec(el || '')
        if (parts) {
            try {
                return new RegExp(parts[1], parts[2])
            } catch(e) {}
        }
        try {
            return new RegExp(el)
        } catch(e) {
            return null
        }
    }).filter(Boolean)
}

// Events:
// stream-open
// stream-close
// stream-inactive stream-inactive:hash:idx

// stream-cached stream-cached:hash:idx
// stream-progress stream-progress:hash:idx
 
// engine-create
// engine-created

// engine-active
// engine-idle
// engine-inactive

// TODO Provide option for those to be changed
EngineFS.STREAM_TIMEOUT = 30*1000; // how long must a stream be unused to be considered 'inactive'
EngineFS.ENGINE_TIMEOUT = 60*1000;
EngineFS.UNUSED_ENGINE_TIMEOUT = 10*60*1000; // same, for an engine that was requested but never streamed from

var engines = { };

// next 3 methods are overwritten in stremio-server/init.js

EngineFS.getDefaults = function(ih) {
    return {
        peerSearch: { min: 40, max: 200, sources: [ "dht:"+ih ] },
        dht: false, tracker: false, // LEGACY ARGS, disable because we use peerSearch
    }
};

EngineFS.getCachePath = function(ih) {
    return path.join(os.tmpdir(), ih);
};

EngineFS.beforeCreateEngine = function(hash, cb) {
    cb()
};

function createEngine(infoHash, options, cb)
{
    if (options.stream && !options.torrent) {
        options.torrent = options.stream
    }
    // this is used to adapt the options for
    // fs cache when using tv env
    EngineFS.beforeCreateEngine(infoHash, function() {
        if (! EngineFS.engine) throw new Error("EngineFS requires EngineFS.engine to point to engine constructor");

        if (typeof(options) === "function") { cb = options; options = null; }
        cb = cb || function() { };
        EngineFS.once("engine-ready:"+infoHash, function() { cb(null, engines[infoHash]) });

        options = Object.assign(EngineFS.getDefaults(infoHash), options || { });
        options.path = options.path || EngineFS.getCachePath(infoHash);

        Emit(["engine-create", infoHash, options]);
        
        var torrent = options.torrent || "magnet:?xt=urn:btih:"+infoHash;

        options.id = spoofedPeerId()

        var isNew = !engines[infoHash];
        var e = engines[infoHash] = engines[infoHash] || EngineFS.engine(torrent, options);
        e.swarm.resume(); // In case it's paused

        // needed for stats
        e.options = options; 

        if (isNew && options.peerSearch) {
            var peerSources = []

            // torrent can be an object or a string and we need this to be foolproof, the only way
            // this condition will fail is if torrent.announce is a string, which should not be possible
            if (((torrent || {}).announce || []).length) {
                peerSources = peerSources
                                .concat(torrent.announce)
                                .map(function(src) { return 'tracker:' + src })
                                .concat('dht:' + infoHash)
            } else
                peerSources = options.peerSearch.sources

            // announce to trackers with the peer id the swarm uses on the wire (options.id, a 20-char
            // spoofed client id); without it peer-search sends its fixed id. No port: the engine does not
            // listen for incoming connections, so peer-search keeps announcing its default.
            new PeerSearch(peerSources, e.swarm, Object.assign({ peerId: options.id }, options.peerSearch));
        }
        if (isNew && options.swarmCap) {
            var updater = updateSwarmCap.bind(null, e, options.swarmCap);
            e.swarm.on("wire", updater);
            e.swarm.on("wire-disconnect", updater);
            e.on("download", updater);
        }
        if (options.growler && e.setFloodedPulse) e.setFloodedPulse(options.growler.flood, options.growler.pulse);
        
        if (isNew) {
            e.on("error", function(err) { EngineFS.emit("engine-error:"+infoHash, err); EngineFS.emit("engine-error", infoHash, err); });    
            e.on("invalid-piece", function(p) { EngineFS.emit("engine-invalid-piece:"+infoHash, p); EngineFS.emit("engine-invalid-piece", infoHash, p); });    
            Emit(["engine-created", infoHash]);
        }

        e.ready(function() { EngineFS.emit("engine-ready:"+infoHash, e.torrent); EngineFS.emit("engine-ready", infoHash, e.torrent); })
    })
}

function updateSwarmCap(e, opts)
{
    var unchoked = e.swarm.wires.filter(function(peer) { return !peer.peerChoking }).length;
    var primaryCond = true

    // Policy note: maxBuffer simply overrides maxSpeed; we may consider adding a "primaryCond ||" on the second line, also factoring in maxSpeed
    if (opts.maxSpeed) primaryCond = e.swarm.downloadSpeed() > opts.maxSpeed
    if (opts.maxBuffer) primaryCond = calcBuffer(e) > opts.maxBuffer

    var minPeerCond = unchoked > opts.minPeers

    if (primaryCond && minPeerCond) e.swarm.pause()
    else e.swarm.resume();
}

function calcBuffer(e) 
{
    // default is 0, so as to behave as if buffer is not filled
    var buf = 0

    var n = 0 // number of selections
    var b = 0 // aggregate of all selection ratios

    e.selection.forEach(function(sel) {
        if (! (sel.readFrom > 0 && sel.selectTo > 0)) return

        var bufferPieces = sel.selectTo - sel.readFrom  // desired buffer length
        var prog = ( (sel.from + sel.offset) - sel.readFrom) / bufferPieces

        b += prog
        n++
    })

    if (n > 0) buf = b / n

    // perhaps use debug() here ?
    //console.log('buffer', buf)

    return buf
}

function getFilename(infoHash, fileIdx)
{
    if (existsEngine(infoHash))
        return (getEngine(infoHash).files[fileIdx] || {}).name

    return false
}

function getSelections(infoHash)
{
    return (engines[infoHash.toLowerCase()] || {}).selection || []
}

function getEngine(infoHash) 
{
    return engines[infoHash.toLowerCase()]; 
}

function existsEngine(infoHash)
{
    return !!engines[infoHash.toLowerCase()]; 
}

function removeEngine(infoHash, cb)
{
    if (!existsEngine(infoHash)) {
        if (cb) cb()
        return;
    }
    // no longer listed while it closes its files: a request that comes now needs a new engine, and a second removal must not close it again
    var e = engines[infoHash.toLowerCase()];
    delete engines[infoHash.toLowerCase()];
    e.destroy(function() {
        Emit(["engine-destroyed", infoHash])
        if (cb) cb();
    });
}

function settingsEngine(infoHash, settings) 
{
   var e = getEngine(infoHash);
   if (!e) return;
   if (settings.hasOwnProperty("writeQueue") && e.store.writequeue) e.ready(function() {
        if (settings.writeQueue == "PAUSE") { 
            e.store.writequeue.pause(); 
            setTimeout(function() { e.store.writequeue.resume() }, 50*1000); // Done for safety reasons
        }
        else e.store.writequeue.resume(); // no need for ready, since it's by default resumed
   });
   
   if (settings.swarm == "PAUSE") e.swarm.pause();
   if (settings.swarm == "RESUME") e.swarm.resume();
}

function statsEngine(infoHash, idx)
{
    if (!existsEngine(infoHash)) return null;
    return getStatistics(getEngine(infoHash), idx);
}

function listEngines()
{
    return Object.keys(engines);
}

function keepConcurrency(hash, concurrency) {
    const enginesCount = listEngines().length + (existsEngine(hash) ? 0 : 1) // math in future engine, unless it already exists
    if (!concurrency || enginesCount <= concurrency) return Promise.resolve()
    console.log('keep concurrency', concurrency)
    const filteredEngines = listEngines().filter(ih => (ih.toLowerCase() !== hash.toLowerCase() && getSelections(ih).length === 0));

    const enginesToRemove = filteredEngines.slice(0, enginesCount - concurrency);

    if (!enginesToRemove.length) return Promise.resolve()
    return new Promise((resolve) => {
        enginesToRemove.forEach((ih, idx) => {
            console.log(`remove engine ${ih}`)
            removeEngine(ih, () => {
                if (idx === enginesToRemove.length -1)
                    resolve();
            });
        });
    });
}

var router = Router();
var externalRouter = Router();

// Emulate opening a stream
function prewarmStream(hash, idx)
{
    //EngineFS.emit("stream-open", hash, idx);
    var e = getEngine(hash);
    if (e) e.ready(function() { e.files[idx].select() }); // select without priority so we start downloading
};

function openPath(path, trackers, fileMustInclude, cb)
{
    // length: 40 ; info hash
    var parts = path.split("/").filter(function(x) { return x });
    if (parts[0] && parts[0].match(IH_REGEX))
    {
        var infoHash = parts[0].toLowerCase();
        var i = Number(parts[1] || -1);

        var opts = {}

        if (trackers) {
            const defaults = EngineFS.getDefaults(infoHash)
            opts.peerSearch = {
                min: defaults.peerSearch.min,
                max: defaults.peerSearch.max,
                sources: trackers
            }
        }

        createEngine(infoHash, opts, function(err, engine)
        {
            if (err) return cb(err);
            if (! engine) return cb(notFound("Engine was removed"));

            if ((fileMustInclude || []).length) {
                // we prefer fileMustInclude over fileIdx
                engine.files.find(function(file, idx) {
                    return !!fileMustInclude.find(function(reg) {
                        if (safeStatelessRegex(file.name, reg, 500)) {
                            i = idx
                            return true
                        }
                        return false
                    })
                })
            }

            if (isNaN(i)) {
                // presume use of filename in path
                var name = decodeURIComponent(parts[1])
                engine.files.some(function(file, idx) {
                  if (name === file.name) {
                    i = idx;
                    return true;
                  }
                })
                if (isNaN(i)) return cb(notFound("Cannot parse path: info hash received, but invalid file index or file name"));
            } else if (i === -1) {
                var engineStats = getStatistics(engine)
                if (engineStats.files) {
                    // we don't have a default file idx
                    // so we will guess it for the clients
                    i = GuessFileIdx(engineStats.files, {})
                }
            }

            if (! engine.files[i]) return cb(notFound("Torrent does not contain file with index "+i));
            
            cb(null, engine.files[i], engine);
        });
        return;
    }
    
    // length: 64 ; Linvo Hash ; TODO
    if (parts[0] && parts[0].length == 64)
    {
        /* Large TODO
         */
        return cb(new Error("Not implemented yet"));
    }
    
    cb(notFound("Cannot parse path"));
}

// Errors caused by the request path, not by the server: answered with 404 and
// logged as one line (a stack trace per stray request used to flood the log
// the desktop shell attaches to crash reports).
function notFound(message)
{
    var err = new Error(message);
    err.statusCode = 404;
    return err;
}

/* Basic routes
 */
var jsonHead = { "Content-Type": "application/json" };
router.use(sendCORSHeaders);
router.get("/favicon.ico", function(req, res) { res.writeHead(404, jsonHead); res.end() });
router.get("/:infoHash/stats.json", function(req, res) { res.writeHead(200, jsonHead); res.end(JSON.stringify(getStatistics(getEngine(req.params.infoHash)))) });
router.get("/:infoHash/:idx/stats.json", function(req, res) { res.writeHead(200, jsonHead); res.end(JSON.stringify(getStatistics(getEngine(req.params.infoHash), req.params.idx))) });
router.get("/stats.json", function(req, res) { 
    res.writeHead(200, jsonHead);
    var stats = { };
    if (req.url.match('sys=1')) stats['sys'] = { loadavg: os.loadavg(), cpus: os.cpus() }
    for (var ih in engines) stats[ih] = getStatistics(engines[ih]);
    res.end(JSON.stringify(stats)); 
});

router.all("/:infoHash/create", function(req, res) {
    var ih = req.params.infoHash.toLowerCase();
    var body = req.body || { }
    if (ih.match(IH_REGEX)) holdEngine(ih, res);

    createEngine(ih, body, function() {
        res.writeHead(200, jsonHead);
        var engineStats = getStatistics(engines[ih])
        if (engineStats.files) {
            var fileMustInclude = parseFileMustInclude([].concat(body.fileMustInclude || []))
            if (fileMustInclude.length) {
                engineStats.files.find(function(file, idx) {
                    return !!fileMustInclude.find(function(reg) {
                        if (safeStatelessRegex(file.name, reg, 500)) {
                            engineStats.guessedFileIdx = idx
                            return true
                        }
                        return false
                    })
                })
            }
            if (body.guessFileIdx && !engineStats.hasOwnProperty('guessedFileIdx')) {
                // we don't have a default file idx
                // so we will guess it for the clients
                engineStats.guessedFileIdx = GuessFileIdx(engineStats.files, body.guessFileIdx)
            }
        }
        res.end(JSON.stringify(engineStats));
    });
});

router.all("/create", function(req, res) {
    var from = req.body.from
    var blob = req.body.blob
    
    if (typeof(blob) === 'string') {
        onBlob(null, Buffer.from(blob, 'hex'))
    } else {
        if (typeof(from) !== 'string') return onErr()

        if (from.indexOf('http') === 0) {
            fetch(from).then(function(res) { return res.buffer() })
            .then(function(buf) {
                onBlob(null, buf)
            }).catch(onErr)
        } else {
            fs.readFile(req.body.from, onBlob)
        }
    }

    function onBlob(err, blob) {
        if (err) return onErr(err)

        var ih = null
        var parsed = null

        try {
            parsed = parseTorrentFile(blob)
            ih = parsed.infoHash.toLowerCase()
        } catch(e) { return onErr(e) }

        holdEngine(ih, res);
        createEngine(ih, { torrent: parsed }, function(err, res) {
            if (err) onErr(err)
            else onSuccess(res)
        })
    }

    function onErr(err) {
        res.writeHead(500)
        res.end()
        console.error(err)
    }

    function onSuccess(result) {
        res.writeHead(200, jsonHead)
        res.end(JSON.stringify(getStatistics(result)))
    }
});

router.get("/:infoHash/remove", function(req, res) { 
    removeEngine(req.params.infoHash, function() {
        res.writeHead(200, jsonHead); res.end(JSON.stringify({})); 
    }); 
});
router.get("/removeAll", function(req, res) { 
    for (var ih in engines) removeEngine(ih);
    res.writeHead(200, jsonHead); res.end(JSON.stringify({})); 
});

function handleTorrent(req, res, next) {
    var u = parseRequestUrl(req.url);
    var trackers = u.query.tr && [].concat(u.query.tr)
    var fileMustInclude = parseFileMustInclude(u.query.f && [].concat(u.query.f))
    var ih = u.pathname.split("/")[1] || "";
    if (ih.match(IH_REGEX)) holdEngine(ih.toLowerCase(), res);
    var gone = false;
    res.on("close", function() { gone = true });
    openPath(u.pathname, trackers, fileMustInclude, function(err, handle, e)
    {
        if (err) {
            res.statusCode = err.statusCode || 500;
            if (res.statusCode >= 500) console.error(err);
            else console.error("enginefs: " + res.statusCode + " " + err.message);
            return res.end();
        }

        if (u.query.external) {
            res.statusCode = 307;
            res.setHeader("Location", "/" + e.infoHash + "/" + encodeURIComponent(handle.name) + (u.query.download ? '?download=1' : ''));
            return res.end();
        }
        
        // Handle LinvoFS events
        EngineFS.emit("stream-open", e.infoHash, e.files.indexOf(handle));

        var closed = false;
        var emitClose = function() { 
            if (closed) return;
            closed = true;
            EngineFS.emit("stream-close", e.infoHash, e.files.indexOf(handle));
        };
        res.on("finish", emitClose);
        res.on("close", emitClose);
        // the client left while we were waiting for the metadata, and 'close' won't come again: same as a player that closes now
        if (gone) return emitClose();

        req.connection.setTimeout(24*60*60*1000);
        //req.connection.setTimeout(0);

        var range = req.headers.range;
        if (range && range.endsWith('-')) {
           var defaults = EngineFS.getDefaults(e.infoHash);
           if (!defaults.circularBuffer)
              prewarmStream(e.infoHash, e.files.indexOf(handle));
        }
        var ranges = range && rangeParser(handle.length, range);
        if (ranges === -1) {
            // unsatisfiable, e.g. starts past the end of the file
            res.statusCode = 416;
            res.setHeader("Content-Range", "bytes */"+handle.length);
            return res.end();
        }
        // malformed ranges (-2) are ignored and the whole file is served
        range = Array.isArray(ranges) ? ranges[0] : undefined;
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Type", mime.lookup(handle.name));
        res.setHeader("Cache-Control", "max-age=0, no-cache");
        if (u.query.download) res.setHeader("Content-Disposition", contentDisposition(handle.name));
        if (u.query.subtitles) res.setHeader("CaptionInfo.sec", u.query.subtitles);

        //res.setHeader("Access-Control-Max-Age", "1728000");
        
        var opts = { };
        if (req.headers["enginefs-prio"]) opts.priority = parseInt(req.headers["enginefs-prio"]) || 1;

        if (!range) {
            res.setHeader("Content-Length", handle.length);
            if (req.method === "HEAD") return res.end();
            pump(handle.createReadStream(opts), res);
            return;
        }

        res.statusCode = 206;
        res.setHeader("Content-Length", range.end - range.start + 1);
        res.setHeader("Content-Range", "bytes "+range.start+"-"+range.end+"/"+handle.length);

        if (req.method === "HEAD") return res.end();
        pump(handle.createReadStream(Object.assign(range, opts)), res);  
    });
}

router.get("/:infoHash/:idx", sendDLNAHeaders, handleTorrent);

router.get("/:infoHash/:idx/*", sendDLNAHeaders, handleTorrent);

/* Front-end: HTTP
 */
function createApp()
{
    var app = connect();

    app.use(function(req, res, next) { 
        Object.assign(req, parseRequestUrl(req.url));
        if (EngineFS.loggingEnabled) console.log("-> "+req.method+" "+req.path+" "+(req.headers["range"] || "")); next();
    });

    // becauce of /create blob body
    app.use(bodyParser.json({ limit: '3mb' }));
    app.use(bodyParser.urlencoded({ extended: true }));
    app.use(externalRouter);
    app.use(router);

    return app;
};

function createServer(port)
{
    var http = require("http");
    var server = http.createServer(createApp()); 
    if (port) server.listen(port);
    return server;
};

function sendCORSHeaders(req, res, next)
{
    // Allow CORS requests to specify byte ranges.
    // The `Range` header is not a "simple header", thus the browser
    // will first send OPTIONS request and check Access-Control-Allow-Headers
    // before allowing additional requests.

    if (req.method === 'OPTIONS' && req.headers.origin) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Range');
        res.setHeader('Access-Control-Max-Age', '1728000');

        res.end();
        return true;
    }

    if(req.headers.origin) {
        res.setHeader('Access-Control-Allow-Origin', '*');
    }

    if (next) next();
} 

function sendDLNAHeaders(req, res, next)
{
    res.setHeader("transferMode.dlna.org", "Streaming");
    res.setHeader("contentFeatures.dlna.org", "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=017000 00000000000000000000000000");
   
    if (next) next();
}

/* Front-end: FUSE
 */
// TODO


function getStatistics(e, idx)
{
    if (!e) return null;
    var s = {
        infoHash: e.infoHash,

        name: e.torrent && e.torrent.name,

        peers: e.swarm.wires.length,
        unchoked: e.swarm.wires.filter(function(peer) { return !peer.peerChoking }).length,
        queued: e.swarm.queued,
        unique: Object.keys(e.swarm._peers).length,

        connectionTries: e.swarm.tries,
        swarmPaused: e.swarm.paused,
        swarmConnections: e.swarm.connections.length,
        swarmSize: e.swarm.size,

        selections: e.selection,
        wires: idx!==undefined ? null : e.swarm.wires.filter(function(peer) { return !peer.peerChoking }).map(function(wire) { 
           return { 
              requests: wire.requests.length, address: wire.peerAddress,
              amInterested: wire.amInterested, isSeeder: wire.isSeeder,
              downSpeed:  wire.downloadSpeed(), upSpeed: wire.uploadSpeed()
           } 
        }),

        files: e.torrent && e.torrent.files,

        downloaded: e.swarm.downloaded,
        uploaded: e.swarm.uploaded,

        downloadSpeed: e.swarm.downloadSpeed(),
        uploadSpeed: e.swarm.uploadSpeed(),
        
        sources: e.swarm.peerSearch && e.swarm.peerSearch.stats(),
        peerSearchRunning: e.swarm.peerSearch ? e.swarm.peerSearch.isRunning() : undefined,

        opts: e.options,
            
        //dht: !!e.dht,
        //dhtPeers: e.dht ? Object.keys(e.dht.peers).length : null,
        //dhtVisited: e.dht ? Object.keys(e.dht.visited).length : null
    };
    // TODO: better stream-specific data; e.g. download/uploaded should only be specific to this stream
    if (!isNaN(idx) && e.torrent && e.torrent.files[idx]) {
        Object.assign(s, getStreamStats(e, e.torrent.files[idx]));
    };
    return s;
}

function getStreamStats(e, file) 
{
    var stats = { };

    stats.streamLen = file.length;
    stats.streamName = file.name;

    var startPiece = (file.offset / e.torrent.pieceLength) | 0;
    var endPiece = ((file.offset+file.length-1) / e.torrent.pieceLength) | 0;
    var availablePieces = 0;
    for (var i=startPiece; i<=endPiece; i++) if (e.bitfield.get(i)) availablePieces++;
    // a file that doesn't start on a piece boundary spans one more piece than length / pieceLength
    var filePieces = endPiece - startPiece + 1;
    
    stats.streamProgress = availablePieces/filePieces;

    return stats;
}


/*
* Emit events
* stream-cached:fileID filePath file
* stream-progress:fileID filePath percent 
*/
EngineFS.on("stream-open", function(infoHash, fileIndex) { var e = getEngine(infoHash); e.ready(function() 
{
    var file = e.torrent.files[fileIndex];
    if (file.__cacheEvents) return;
    file.__cacheEvents = true;
    EngineFS.emit("stream-created", infoHash, fileIndex, file);

    var startPiece = (file.offset / e.torrent.pieceLength) | 0;
    var endPiece = ((file.offset+file.length-1) / e.torrent.pieceLength) | 0;
    var fpieces = [ ];
    for (var i=startPiece; i<=endPiece; i++) if (! e.bitfield.get(i)) fpieces.push(i);
    var filePieces = endPiece - startPiece + 1;
    var fpath = e.store.getDest && e.store.getDest(fileIndex); // getDest not supported in all torrent-stream versions

    var onDownload = function(p) {
        // remove from array
        if (p !== undefined) {
            var idx = fpieces.indexOf(p);
            if (idx == -1) return;
            fpieces.splice(idx, 1);
        }

        EngineFS.emit("stream-progress:"+infoHash+":"+fileIndex, (filePieces-fpieces.length)/filePieces, fpath);

        if (fpieces.length) return;

        EngineFS.emit("stream-cached:"+infoHash+":"+fileIndex, fpath, file);
        EngineFS.emit("stream-cached", infoHash, fileIndex, fpath, file);

        e.removeListener("download", onDownload);
        e.removeListener("verify", onDownload);
    };
    //e.on("download", onDownload); // only consider verified pieces downloaded, 
    e.on("verify", onDownload);  // since last torrent-stream only verify guarantees that piece is written

    onDownload(); // initial call in case file is already done

    /* New torrent-stream writes pieces only when they're verified, which means virtuals are
     * not going to be written down, which means we have a change to play a file without having it
     * fully commited to disk; make sure we do that by downloading the entire file in verified pieces 
     * 
     * Plus, we always guarantee we have the whole file requested
     *
     * The fallback to || e.torrent.pieceLength is there to make sure this works even with virtual pieces disabled
     */
    var vLen = e.torrent.realPieceLength || e.torrent.verificationLen || e.torrent.pieceLength;
    var startPiece = (file.offset / vLen) | 0;
    var endPiece = ((file.offset+file.length-1) / vLen) | 0;
    var ratio = vLen / e.torrent.pieceLength;
    if (! e.buffer) e.select(startPiece*ratio, (endPiece+1)*ratio, false);
}) });


/*  
 * More events wiring: stream-inactive, engine-active, engine-idle, engine-inactive
 */
function Emit(args)
{
    // Allow us to listen to events for a specific stream as well as in general (e.g. stream-close(hash,idx) vs stream-close:hash:idx)
    EngineFS.emit.apply(EngineFS, args);
    EngineFS.emit(args.join(":"));
};

new Counter(EngineFS, "stream-open", "stream-close", function(hash, idx) { return hash+":"+idx }, function(hash, idx) { 
    Emit(["stream-active",hash,idx])
}, function(hash, idx) {  
    if (existsEngine(hash))
        Emit(["stream-inactive",hash,idx])
}, function() { return EngineFS.STREAM_TIMEOUT });

var streamed = new Counter(EngineFS, "stream-open", "stream-close", function(hash, idx) { return hash }, function(hash) {
    Emit(["engine-active",hash]);
}, function(hash) {  
    if (existsEngine(hash))
        Emit(["engine-inactive",hash]);
}, function() { return EngineFS.ENGINE_TIMEOUT }); // Keep engines active for STREAM_TIMEOUT * 60

// The counter above starts with the first stream. Without this one, an engine whose client left before there was one (e.g. because the
// metadata took too long) would run until the server exits
new Counter(EngineFS, "engine-request", "engine-request-end", function(hash) { return hash }, function() { }, function(hash) {
    if (existsEngine(hash) && !streamed.has(hash))
        Emit(["engine-inactive",hash]);
}, function() { return EngineFS.UNUSED_ENGINE_TIMEOUT });

// Keeps the engine for as long as the client waits for this response
function holdEngine(infoHash, res)
{
    var done = false;
    var end = function() {
        if (done) return;
        done = true;
        EngineFS.emit("engine-request-end", infoHash);
    };
    EngineFS.emit("engine-request", infoHash);
    res.on("finish", end);
    res.on("close", end);
}

new Counter(EngineFS, "stream-created", "stream-cached", function(hash, idx) { return hash }, function() { }, function(hash) {  
    if (existsEngine(hash))
        Emit(["engine-idle",hash]);
}, function() { return EngineFS.STREAM_TIMEOUT });


EngineFS.http = createServer;
EngineFS.app = createApp;

EngineFS.sendCORSHeaders = sendCORSHeaders;
EngineFS.sendDLNAHeaders = sendDLNAHeaders;

EngineFS.create = createEngine;
EngineFS.exists = existsEngine;
EngineFS.getFilename = getFilename;
EngineFS.remove = removeEngine;
EngineFS.settings = settingsEngine;
EngineFS.stats = statsEngine;
EngineFS.list = listEngines;
EngineFS.getSelections = getSelections;
EngineFS.keepConcurrency = keepConcurrency;

EngineFS.prewarmStream = prewarmStream;

EngineFS.router = externalRouter;

EngineFS.loggingEnabled = false;

EngineFS.getRootRouter = function() {
    // if you want to use this, make sure you are also using bodyParser for json and urlencoded
    return router
};

module.exports = EngineFS;
