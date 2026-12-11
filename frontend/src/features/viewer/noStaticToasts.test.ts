/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(process.cwd(), 'src', 'features');
/** Folders whose components can appear on a viewer route, and the header that sits over it. */
const FOLDERS = ['viewer', 'ai', 'review', 'annotations', 'reports', 'layout'];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('viewer popups', () => {
  it('use the toasts and dialogs of the surrounding App, never the static ones', () => {
    const offenders = FOLDERS.flatMap((folder) => sources(join(ROOT, folder))).filter((file) => {
      const text = readFileSync(file, 'utf8');
      const staticImport = /import\s*\{[^}]*\b(message|notification)\b[^}]*\}\s*from\s*'antd'/.test(
        text,
      );
      return staticImport || /\bModal\.(confirm|info|success|error|warning)\(/.test(text);
    });
    expect(offenders).toEqual([]);
  });
});
