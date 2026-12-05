import { test } from "node:test";
import assert from "node:assert/strict";
import { dedicatedPromptPath } from "../lib/prompt-path.ts";

test("dedicated prompt resolves identically from BB source URL and direct built bundle",()=>{
  const expected="/opt/public-plugins/murmur/prompts/murmur-dedicated.md";
  assert.equal(dedicatedPromptPath("file:///opt/public-plugins/murmur/server.ts"),expected);
  assert.equal(dedicatedPromptPath("file:///opt/public-plugins/murmur/dist/server.js"),expected);
});
