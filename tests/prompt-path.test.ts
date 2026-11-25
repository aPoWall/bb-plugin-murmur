import { test } from "node:test";
import assert from "node:assert/strict";
import { dedicatedPromptPath } from "../lib/prompt-path.ts";

test("dedicated prompt resolves identically from BB source URL and direct built bundle",()=>{
  const expected="/opt/lifecoach/bb-plugins/bb-plugin-murmur/prompts/murmur-dedicated.md";
  assert.equal(dedicatedPromptPath("file:///opt/lifecoach/bb-plugins/bb-plugin-murmur/server.ts"),expected);
  assert.equal(dedicatedPromptPath("file:///opt/lifecoach/bb-plugins/bb-plugin-murmur/dist/server.js"),expected);
});
