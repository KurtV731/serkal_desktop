"use strict";

const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {createSessionDiagnostics}=require("../2 src/common/session-diagnostics");

const directory=fs.mkdtempSync(path.join(os.tmpdir(),"serkal-diagnostics-"));
try {
  const legacyCurrent=path.join(directory,"diagnostics-current.jsonl");
  const legacyPrevious=path.join(directory,"diagnostics-previous.jsonl");
  fs.writeFileSync(legacyCurrent,"legacy-current\n");
  fs.writeFileSync(legacyPrevious,"legacy-previous\n");

  const oldVersion=createSessionDiagnostics(directory,"1.2.13");
  assert.equal(oldVersion.start(),false);
  oldVersion.record("OLD_VERSION_FAILURE","ERROR");
  const oldReport=fs.readFileSync(path.join(directory,"diagnostics-1.2.13-current.jsonl"),"utf8");

  const currentVersion=createSessionDiagnostics(directory,"1.2.14");
  assert.equal(currentVersion.start(),false);
  currentVersion.record("CURRENT_VERSION_FAILURE","ERROR");
  const report=currentVersion.report();
  assert.match(report,/"version":"1.2.14"/);
  assert.match(report,/CURRENT_VERSION_FAILURE/);
  assert.doesNotMatch(report,/OLD_VERSION_FAILURE/);
  assert.doesNotMatch(report,/legacy-current/);

  currentVersion.record("DIAGNOSTIC_REPORT_SENT");
  const current=fs.readFileSync(path.join(directory,"diagnostics-1.2.14-current.jsonl"),"utf8");
  assert.match(current,/DIAGNOSTIC_REPORT_SENT/);

  currentVersion.clearReport(report);
  assert.equal(fs.existsSync(path.join(directory,"diagnostics-1.2.14-previous.jsonl")),false);
  assert.equal(fs.readFileSync(legacyCurrent,"utf8"),"legacy-current\n");
  assert.equal(fs.readFileSync(legacyPrevious,"utf8"),"legacy-previous\n");
  assert.match(oldReport,/OLD_VERSION_FAILURE/);
  console.log("Session diagnostics: version isolation, sent marker and report clearing passed");
} finally {
  fs.rmSync(directory,{recursive:true,force:true});
}
