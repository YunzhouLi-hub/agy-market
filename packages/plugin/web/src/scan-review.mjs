export function groupScanFindings(report, diff) {
  const key = f => JSON.stringify([f.ruleId, f.severity, f.file, f.line, f.evidence, f.evidenceKey]);
  const added = new Map();
  for (const finding of diff?.newFindings || []) {
    const id = key(finding);
    added.set(id, (added.get(id) || 0) + 1);
  }

  const groups = new Map();
  for (const finding of report.findings) {
    const id = key(finding);
    const isNew = (added.get(id) || 0) > 0;
    if (isNew) added.set(id, added.get(id) - 1);
    const groupKey = JSON.stringify([finding.ruleId, finding.category, finding.kind, finding.severity, finding.file, isNew, finding.evidence]);
    if (!groups.has(groupKey)) groups.set(groupKey, { ...finding, isNew, count: 0, lines: new Set() });
    const group = groups.get(groupKey);
    group.count++;
    if (finding.line > 0 && group.lines.size < 6) group.lines.add(finding.line);
  }

  const sections = { review: [], current: [], high: [], medium: [], low: [] };
  let highCount = 0;
  for (const group of groups.values()) {
    const current = !diff || group.isNew;
    if (current && group.severity === 'high') highCount += group.count;
    if (group.kind === 'policy' || group.kind === 'coverage') sections.review.push(group);
    else if (current) sections.current.push(group);
    else sections[group.severity].push(group);
  }
  const rank = { high: 0, medium: 1, low: 2 };
  sections.current.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { sections, highCount };
}
