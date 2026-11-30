import test from "node:test";
import assert from "node:assert/strict";

import {
  channelLabel,
  inferMode,
  payloadForSend,
  validatePayload,
  shortOrigin,
  messagePreview,
  directionLabel
} from "../js/core/utils/message-data.js";
import {
  frameKey,
  splitFrameKey,
  pathLabel,
  descriptorLabel,
  buildFrameTree,
  flattenFrames,
  frameForDescriptor
} from "../js/core/utils/frames.js";
import { buildTarget, buildSendCommand, canSend } from "../js/messaging/commands.js";
import {
  state, addMessage, replaceMessages, clearMessages, selectMessage, selectedMessage,
  visibleMessages, toggleSortOrder
} from "../js/core/state.js";

test("channel labels fall back safely", () => {
  assert.equal(channelLabel("window"), "window");
  assert.equal(channelLabel("sharedWorker"), "SharedWorker");
  assert.equal(channelLabel("custom"), "custom");
  assert.equal(channelLabel(null), "message");
});

test("inferMode maps captured data kinds", () => {
  assert.equal(inferMode({ dataKind: "string" }), "string");
  assert.equal(inferMode({ dataKind: "object" }), "json");
  assert.equal(inferMode({ dataKind: "array" }), "json");
  assert.equal(inferMode({ dataKind: "ArrayBuffer" }), "binary");
  assert.equal(inferMode({ dataKind: "Uint8Array" }), "binary");
  assert.equal(inferMode(null), "auto");
});

test("payloadForSend resolves auto using the captured kind", () => {
  assert.deepEqual(payloadForSend("hello", "auto", { dataKind: "string" }), { mode: "string", text: "hello" });
  assert.deepEqual(payloadForSend("42", "auto", { dataKind: "number" }), { mode: "number", text: "42" });
  assert.deepEqual(payloadForSend("{\"ok\":true}", "auto", { dataKind: "object" }), { mode: "json", text: "{\"ok\":true}" });
  assert.deepEqual(payloadForSend("", "original", { dataKind: "object" }), { mode: "original" });
});

test("validatePayload rejects malformed values", () => {
  assert.equal(validatePayload("{\"a\":1}", "json"), true);
  assert.throws(() => validatePayload("{", "json"), /Invalid JSON/);
  assert.throws(() => validatePayload("", "json"), /empty/);
  assert.throws(() => validatePayload("nope", "number"), /not a number/);
  assert.throws(() => validatePayload("yes", "boolean"), /true or false/);
  assert.equal(validatePayload("AQID", "binary"), true);
});

test("small display helpers do not throw", () => {
  assert.equal(shortOrigin("http://127.0.0.1:8123"), "127.0.0.1:8123");
  assert.equal(shortOrigin("null"), "opaque");
  assert.equal(messagePreview({ preview: " a  b " }), "a b");
  assert.equal(directionLabel("in"), "Delivered");
  assert.equal(directionLabel("out"), "Outgoing");
});

test("frame keys and paths are stable", () => {
  assert.equal(frameKey(9, 4), "9:4");
  assert.deepEqual(splitFrameKey("9:4"), { tabId: 9, frameId: 4 });
  assert.equal(pathLabel([]), "top");
  assert.equal(pathLabel([0, 2]), "frame 0.2");
  assert.equal(descriptorLabel({ kind: "window", path: [1] }), "window frame 1");
});

test("frame trees preserve parent/child order", () => {
  const frames = [
    { tabId: 1, frameId: 0, parentFrameId: -1, path: [], url: "https://a.test/" },
    { tabId: 1, frameId: 4, parentFrameId: 0, path: [0], url: "https://a.test/child" },
    { tabId: 1, frameId: 5, parentFrameId: 0, path: [1], url: "https://b.test/" },
    { tabId: 2, frameId: 0, parentFrameId: -1, path: [], url: "https://other.test/" }
  ];
  const tree = buildFrameTree(frames, 1);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].frameId, 0);
  assert.deepEqual(tree[0].children.map((node) => node.frameId), [4, 5]);
  const flat = flattenFrames(tree);
  assert.deepEqual(flat.map((entry) => entry.frame.frameId), [0, 4, 5]);
  assert.deepEqual(flat.map((entry) => entry.depth), [0, 1, 1]);
});

test("frame trees sort sibling paths numerically", () => {
  const frames = [{ tabId: 1, frameId: 0, parentFrameId: -1, path: [], url: "https://a.test/" }];
  for (let index = 0; index <= 10; index += 1) {
    frames.push({
      tabId: 1,
      frameId: index + 1,
      parentFrameId: 0,
      path: [index],
      url: "https://a.test/" + index
    });
  }
  const tree = buildFrameTree(frames, 1);
  assert.deepEqual(tree[0].children.map((node) => node.frameId), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("frameForDescriptor matches path before URL", () => {
  const frames = [
    { tabId: 1, frameId: 0, path: [], url: "https://a.test/" },
    { tabId: 1, frameId: 4, path: [0], url: "https://a.test/child" }
  ];
  assert.equal(frameForDescriptor({ path: [0] }, frames, 1).frameId, 4);
  assert.equal(frameForDescriptor({ href: "https://a.test/child" }, frames, 1).frameId, 4);
  assert.equal(frameForDescriptor({ path: [9] }, frames, 1), null);
});

test("messages get sequential numbers and the # sort flips order", () => {
  clearMessages();
  state.sortOrder = "desc";
  const first = addMessage({ id: "seq-a", ts: 1, channel: "window", direction: "out" });
  const second = addMessage({ id: "seq-b", ts: 2, channel: "window", direction: "out" });
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.deepEqual(visibleMessages().map((event) => event.seq), [2, 1]);
  toggleSortOrder();
  assert.deepEqual(visibleMessages().map((event) => event.seq), [1, 2]);
  toggleSortOrder();
  clearMessages();
});

test("snapshot replacement keeps capture order and repairs selection", () => {
  clearMessages();
  replaceMessages([
    { id: "snapshot-late", ts: 200, channel: "window", direction: "out" },
    { id: "snapshot-early", ts: 100, channel: "window", direction: "out" }
  ]);
  assert.deepEqual(state.messages.map((event) => event.id), ["snapshot-late", "snapshot-early"]);
  assert.deepEqual(state.messages.map((event) => event.seq), [1, 2]);
  assert.equal(state.nextSeq, 3);
  assert.equal(selectedMessage().id, "snapshot-early");

  selectMessage("snapshot-late");
  replaceMessages(state.messages.slice());
  assert.equal(selectedMessage().id, "snapshot-late");

  replaceMessages([{ id: "snapshot-early", ts: 100, channel: "window", direction: "out" }]);
  assert.equal(selectedMessage().id, "snapshot-early");

  replaceMessages([]);
  assert.equal(state.selectedId, null);
  assert.equal(selectedMessage(), null);
  clearMessages();
});

test("oversized snapshots are trimmed and renumbered without gaps", () => {
  clearMessages();
  const many = [];
  for (let index = 0; index < 3001; index += 1) {
    many.push({ id: "snap-" + index, ts: index, size: 0, channel: "window", direction: "out" });
  }
  replaceMessages(many);
  assert.equal(state.messages.length, 3000);
  assert.equal(state.messages[0].id, "snap-1");
  assert.equal(state.messages[0].seq, 1);
  assert.equal(state.messages[state.messages.length - 1].seq, 3000);
  assert.equal(state.nextSeq, 3001);
  assert.equal(selectedMessage().id, "snap-3000");
  clearMessages();
});

test("evicting the selected message moves selection to a surviving neighbour", () => {
  clearMessages();
  for (let index = 0; index <= 3000; index += 1) {
    addMessage({ id: "trim-" + index, ts: index, size: 0, channel: "window", direction: "out" });
  }
  assert.equal(state.selectedId, "trim-1");
  assert.equal(selectedMessage().id, "trim-1");
  assert.equal(state.messages.length, 3000);
  clearMessages();
});

test("incoming window events reply to their source", () => {
  const event = { channel: "window", direction: "in", source: { kind: "window", path: [0] }, meta: {} };
  assert.deepEqual(buildTarget(event, []), { mode: "source" });
  assert.equal(canSend(event), true);
  const command = buildSendCommand(event, "hello", "string", "reply", []);
  assert.equal(command.action, "send");
  assert.equal(command.via, "window");
  assert.equal(command.replyTo, event.id);
  assert.deepEqual(command.target, { mode: "source" });
  assert.deepEqual(command.payload, { mode: "string", text: "hello" });
});
