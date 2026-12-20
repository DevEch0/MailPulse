import test from 'node:test';
import assert from 'node:assert/strict';
import {buildWelcomeContent} from './welcome';

test('buildWelcomeContent formats full stack summary with Socket.IO', () => {
  const result = buildWelcomeContent({
    runtime: 'Bun',
    server: 'Express',
    viewEngine: 'EJS',
    styling: 'Tailwind CSS',
    realtime: true,
  });

  assert.equal(result.eyebrow, 'Server-Rendered Workspace');
  assert.equal(result.heading, 'Ready to build.');
  assert.equal(result.title, 'Web Application');
  assert.equal(
    result.description,
    'Configured with Bun, Express, EJS templates, Tailwind CSS, vanilla JavaScript, and Socket.IO support.',
  );
});

test('buildWelcomeContent omits Socket.IO when realtime is false', () => {
  const result = buildWelcomeContent({
    runtime: 'Bun',
    server: 'Express',
    viewEngine: 'EJS',
    styling: 'Tailwind CSS',
    realtime: false,
  });

  assert.equal(
    result.description,
    'Configured with Bun, Express, EJS templates, Tailwind CSS, and vanilla JavaScript.',
  );
});
