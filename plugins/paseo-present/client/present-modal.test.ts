import assert from "node:assert/strict";
import test from "node:test";
import { presentModalLayout } from "./present-modal.ts";

test("maps artifact kinds to modal layout width, body kind, and icon", () => {
  assert.deepEqual(presentModalLayout("markdown", false), {
    bodyKind: "markdown",
    wide: false,
    icon: "FileText",
  });
  assert.deepEqual(presentModalLayout("file", false), {
    bodyKind: "file",
    wide: false,
    icon: "FileCode",
  });
  assert.deepEqual(presentModalLayout("table", true), {
    bodyKind: "table",
    wide: true,
    icon: "Table",
  });
  // Parsed tabular payload overrides generic "file" kind for wide table layout.
  assert.deepEqual(presentModalLayout("file", true), {
    bodyKind: "table",
    wide: true,
    icon: "Table",
  });
  assert.deepEqual(presentModalLayout("image", false), {
    bodyKind: "image",
    wide: true,
    icon: "Image",
  });
  assert.deepEqual(presentModalLayout("html", false), {
    bodyKind: "html",
    wide: true,
    icon: "Globe",
  });
  assert.deepEqual(presentModalLayout("link", false), {
    bodyKind: "link",
    wide: false,
    icon: "Link",
  });
});
