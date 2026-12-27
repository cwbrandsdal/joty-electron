// The notes renderer owns the library, including edits not yet on disk.
// Only the two authenticated Joty frames may exchange capture commands.
// The main process holds no second library or copies of pending jot text.
function createCaptureRelay(currentUser) {
  let receiver = null;
  let sequence = 0;
  const pending = new Map();

  function settle(id, value) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (value == null || entry.owner !== currentUser()) {
      entry.reject(new Error("Open the main Joty window and try again"));
    } else {
      entry.resolve(value);
    }
  }

  function reset() {
    receiver = null;
    for (const id of pending.keys()) settle(id, null);
  }

  function send(id, request) {
    const entry = pending.get(id);
    if (!entry || !receiver || entry.owner !== receiver.owner || entry.owner !== currentUser()) {
      settle(id, null);
      return;
    }
    try {
      receiver.frame.send("joty:capture-work", { id, request });
    } catch {
      settle(id, null);
    }
  }

  function listen(frame, owner) {
    if (!owner) {
      if (receiver?.frame === frame) reset();
      return;
    }
    if (owner !== currentUser()) return;
    if (receiver?.frame === frame && receiver.owner === owner) return;
    if (receiver) reset();
    receiver = { frame, owner };
    // Only read-only context requests wait for the app's initial sync.
    for (const id of pending.keys()) send(id, { kind: "context" });
  }

  function request(owner, action) {
    if (!owner || owner !== currentUser()) throw new Error("Sign in to the main Joty window first");
    if (action?.kind === "jot") {
      if (
        typeof action.text !== "string" ||
        !["today", "new", "last"].includes(action.target) ||
        (action.target === "last" && typeof action.lastId !== "string") ||
        (action.attachmentNoteId !== undefined &&
          (action.target !== "today" ||
            typeof action.attachmentNoteId !== "string" ||
            !action.attachmentNoteId))
      ) {
        throw new Error("Invalid capture");
      }
    } else if (action?.kind === "attached") {
      if (typeof action.noteId !== "string") throw new Error("Missing note id");
    } else if (action?.kind !== "context" && action?.kind !== "today") {
      throw new Error("Unknown capture action");
    }
    if (!receiver && action.kind !== "context") throw new Error("Joty is still opening");
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      // Never replay a mutation on reconnect or expire it in mid-write.
      const timer = action.kind === "context" ? setTimeout(() => settle(id, null), 30000) : null;
      pending.set(id, { resolve, reject, timer, owner });
      if (receiver) send(id, action);
    });
  }

  function reply(frame, id, value) {
    if (receiver?.frame === frame) settle(id, value);
  }

  return { request, listen, reply, reset };
}

module.exports = { createCaptureRelay };
