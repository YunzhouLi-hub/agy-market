#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGitHubUrl, validateCatalogItem } from '../../shared/src/index.mjs';

/**
 * Validates a community plugin submission JSON file before merging into sources.json or overrides/.
 */
export async function validateSubmissionFile(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  const item = JSON.parse(raw);
  const errors = validateCatalogItem(item);

  if (item.repo?.url) {
    try {
      parseGitHubUrl(item.repo.url);
    } catch (err) {
      errors.push(`repo.url invalid: ${err.message}`);
    }
  }

  return { valid: errors.length === 0, errors, item };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node validate-submission.mjs <path-to-submission.json>');
    process.exit(1);
  }
  validateSubmissionFile(target)
    .then((res) => {
      if (!res.valid) {
        console.error('[validate-submission] FAILED:\n- ' + res.errors.join('\n- '));
        process.exit(1);
      }
      console.log(`[validate-submission] PASSED: ${res.item.id}`);
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
