const assert = require("node:assert/strict");
const test = require("node:test");
const { createCaptureRelay } = require("./capture-relay.cjs");

function setup() {
  let owner = "alice";
  const relay = createCaptureRelay(() => owner);
  const sent = [];
  const frame = {
    send(channel, message) {
      assert.equal(channel, "joty:capture-work");
      sent.push(message);
    },
  };
  return {
    relay,
    frame,
    sent,
    changeOwner: (id) => {
      owner = id;
    },
  };
}

const context = { kind: "context" };
const jot = { kind: "jot", target: "last", lastId: "a", text: "Remember this" };

test("only context waits for the initial pull, and the registered frame owns the reply", async () => {
  const { relay, frame, sent } = setup();
  const read = relay.request("alice", context);
  assert.throws(() => relay.request("alice", jot), /still opening/);
  assert.throws(() => relay.request("alice", { kind: "today" }), /still opening/);
  relay.listen(frame, "bob");
  assert.equal(sent.length, 0);
  relay.listen(frame, "alice");
  relay.listen(frame, "alice");
  assert.deepEqual(sent, [{ id: 1, request: context }]);
  relay.reply({}, 1, "wrong frame");
  const result = { last: null, recent: [] };
  relay.reply(frame, 1, result);
  assert.deepEqual(await read, result);
});

test("a reload never replays a write and stale replies cannot settle a new one", async () => {
  const { relay, frame, sent } = setup();
  relay.listen(frame, "alice");
  const first = relay.request("alice", jot);
  relay.reset();
  const next = { ...frame };
  relay.listen(next, "alice");
  await assert.rejects(first, /main Joty window/);
  assert.equal(sent.length, 1);
  const second = relay.request("alice", jot);
  relay.listen(frame, null);
  relay.reply(frame, 1, "old");
  relay.reply(frame, 2, "stale frame");
  relay.reply(next, 2, "new");
  assert.equal(await second, "new");
  assert.equal(sent.length, 2);
});

test("requires the active account both when sending and when delivering", async () => {
  const { relay, frame, sent, changeOwner } = setup();
  relay.listen(frame, "alice");
  assert.throws(() => relay.request("bob", context), /Sign in/);
  const write = relay.request("alice", jot);
  changeOwner("bob");
  relay.reply(frame, sent[0].id, "stale");
  await assert.rejects(write, /main Joty window/);
  await assert.rejects(relay.request("bob", context), /main Joty window/);
  changeOwner(undefined);
  assert.throws(() => relay.request(undefined, context), /Sign in/);
  assert.equal(sent.length, 1);
});

test("rejects malformed commands and never returns a failed handler's contents", async () => {
  const { relay, frame, sent } = setup();
  relay.listen(frame, "alice");
  for (const action of [
    null,
    { kind: "other" },
    { ...jot, lastId: null },
    { ...jot, text: [] },
    { ...jot, target: "file" },
    { kind: "attached" },
    { ...jot, attachmentNoteId: "daily" },
    { ...jot, target: "today", attachmentNoteId: 123 },
  ]) {
    assert.throws(() => relay.request("alice", action));
  }
  assert.equal(sent.length, 0);
  const write = relay.request("alice", jot);
  relay.reply(frame, sent[0].id, null);
  await assert.rejects(write, /main Joty window/);
});
