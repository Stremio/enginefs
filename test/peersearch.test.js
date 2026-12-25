var test = require("node:test");
var assert = require("node:assert");
var Module = require("module");
var EventEmitter = require("events").EventEmitter;

// record what enginefs hands to peer-search instead of starting real DHT/tracker clients
var calls = [];
function FakePeerSearch(sources, swarm, options) { calls.push({ sources: sources, options: options }) }
var realLoad = Module._load;
Module._load = function(request) {
    if (request === "peer-search") return FakePeerSearch;
    return realLoad.apply(this, arguments);
};
var EngineFS = require("../enginefs");
Module._load = realLoad;

var spoofedPeerId = require("../lib/spoofPeerId");

EngineFS.STREAM_TIMEOUT = EngineFS.ENGINE_TIMEOUT = 10;
EngineFS.getDefaults = function(ih) { return { peerSearch: { min: 40, max: 150, sources: [ "dht:"+ih ] } } };
EngineFS.engine = function(torrent, options) {
    var e = new EventEmitter();
    e.engineOptions = options;
    e.swarm = { resume: function() { }, pause: function() { }, on: function() { }, wires: [] };
    e.ready = function(cb) { setImmediate(cb) };
    e.destroy = function(cb) { setImmediate(cb) };
    return e;
};

function create(ih)
{
    return new Promise(function(resolve) { EngineFS.create(ih, { }, function(err, e) { resolve(e) }) });
}

test("the spoofed peer id is 20 bytes, as peer-search expects", function() {
    for (var i = 0; i < 50; i++) assert.strictEqual(Buffer.byteLength(spoofedPeerId(), "utf8"), 20);
});

test("peer-search gets the swarm's peer id, and the engine options are left as they were", function() {
    var ih = new Array(41).join("a");
    calls = [];
    return create(ih).then(function(e) {
        assert.strictEqual(calls.length, 1);
        var opts = calls[0].options;
        assert.match(opts.peerId, /^-[A-Za-z]{2}\d{4}-[0-9a-f]{12}$/);
        assert.strictEqual(opts.min, 40);
        assert.strictEqual(opts.max, 150);
        assert.strictEqual(opts.port, undefined);
        assert.deepStrictEqual(calls[0].sources, [ "dht:"+ih ]);

        assert.strictEqual(e.engineOptions.id, opts.peerId); // same id the engine (torrent-stream) was created with
        assert.strictEqual(e.options.peerSearch.peerId, undefined); // stats (opts) keep their shape
        return new Promise(function(resolve) { EngineFS.remove(ih, resolve) });
    });
});
