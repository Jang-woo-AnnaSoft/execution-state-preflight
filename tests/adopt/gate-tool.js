"use strict";

// The tool as the gate reads it: this folder's tool.json (the declaration, what the model is given) with
//   the checklist documents of adopt-example/checklist beside it (spec 4.2.1), through connect.js's own
//   withChecklist, so the tests read the documents the way an adopter's gate does.

const path = require("path");
const { withChecklist } = require(path.join(__dirname, "..", "..", "adopt-example", "connect"));

module.exports = withChecklist(require("./tool.json"));
