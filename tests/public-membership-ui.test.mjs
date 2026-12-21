import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const html = read('index.html');
const client = read('js/home.js');
const styles = read('css/home.css');
const owner = read('js/app.js');

test('public membership plans group Firestore data into four responsive selectable cards', () => {
  assert.match(html, /Membership Plans/i);
  assert.match(html, /Choose Your <span class="text-gold">Fitness Plan<\/span>/);
  assert.equal((html.match(/skeleton-card--plan/g) || []).length, 4);
  assert.match(client, /promotionEnabled/);
  assert.match(client, /data-plan-id=.*plan\.id/);
  assert.match(client, /data-plan-group/);
  assert.match(styles, /grid-template-columns: repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(styles, /max-width: 1024px/);
  assert.match(styles, /max-width: 640px/);
  assert.match(styles, /scroll-margin-top: 112px/);
  assert.match(owner, /name="promotionEnabled"/);
  assert.doesNotMatch(client, /₹\s*\d/);
});

