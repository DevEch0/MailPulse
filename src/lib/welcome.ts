export interface StackOptions {
  runtime: string;
  server: string;
  viewEngine: string;
  styling: string;
  realtime?: boolean;
}

export interface WelcomeContent {
  eyebrow: string;
  heading: string;
  title: string;
  description: string;
}

export function buildWelcomeContent(options: StackOptions): WelcomeContent {
  const parts = [
    options.runtime,
    options.server,
    `${options.viewEngine} templates`,
    options.styling,
    'vanilla JavaScript',
  ];

  if (options.realtime) {
    parts.push('Socket.IO support');
  }

  const last = parts.pop();
  const stackSummary = last ? `${parts.join(', ')}, and ${last}` : parts.join(', ');

  return {
    eyebrow: 'Server-Rendered Workspace',
    heading: 'Ready to build.',
    title: 'Web Application',
    description: `Configured with ${stackSummary}.`,
  };
}
