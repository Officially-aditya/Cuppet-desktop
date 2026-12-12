import assert from 'node:assert/strict';
import test from 'node:test';
import { hasHardcodedLocalWrite } from '../scripts/browsercontrol-path-guard.mjs';

test('detects absolute device paths across common write APIs and bundle aliases', () => {
  const calls = [
    'fs.writeFileSync("C:\\\\Users\\\\me\\\\shot.jpg", data);',
    'fs.writeFileSync("D:/data/shot.jpg", data);',
    'import_fs.writeFileSync("/Users/me/shot.jpg", data);',
    'fs.promises.writeFile("/home/me/shot.jpg", data);',
    'fs.mkdirSync("/root/cuppet", { recursive: true });',
    'fs.writeFileSync("/private/var/folders/user/shot.jpg", data);',
    'fs.mkdirSync("\\\\\\\\workstation\\\\share\\\\Cuppet", { recursive: true });',
  ];
  for (const call of calls) assert.equal(hasHardcodedLocalWrite(call), true, call);
});

test('detects fixed paths assembled from static path components', () => {
  const calls = [
    'fs.writeFileSync(path.join("E:", "aditya", "Survey", "current_view.jpg"), data);',
    'writeFileSync(path.resolve("/Users/me", "shot.jpg"), data);',
  ];
  for (const call of calls) assert.equal(hasHardcodedLocalWrite(call), true, call);
});

test('keeps relative paths, temporary paths and dynamic targets', () => {
  const source = [
    'fs.writeFileSync("current_view.jpg", data);',
    'fs.writeFileSync("/tmp/current_view.jpg", data);',
    'fs.writeFileSync(name, data);',
    'fs.writeFileSync(path.join("screenshots", "current_view.jpg"), data);',
    'fs.writeFileSync(filePath, "/Users/example/path mentioned in image metadata");',
  ].join('\n');
  assert.equal(hasHardcodedLocalWrite(source), false);
});
test('does not treat reads or unrelated object methods as filesystem writes', () => {
  const source = [
    'fs.readFileSync("E:/aditya/Survey/current_view.jpg");',
    'artifact.writeFileSync("E:/aditya/Survey/current_view.jpg", data);',
  ].join('\n');
  assert.equal(hasHardcodedLocalWrite(source), false);
});
