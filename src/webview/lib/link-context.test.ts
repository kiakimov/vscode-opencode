import { describe, expect, it } from 'vitest';
import { getLinkContext } from './link-context';

describe('getLinkContext', () => {
  it('replaces selection-based Copy with the complete displayed link text', () => {
    expect(JSON.parse(getLinkContext('Project folder', { path: '/repo/project' }))).toEqual({
      preventDefaultContextMenuItems: true,
      openCodeLinkText: 'Project folder',
      webviewSection: 'openCodeFileLink',
      openCodeFilePath: '/repo/project',
    });
  });

  it('keeps a labeled URL separate from its displayed text', () => {
    const url = 'https://example.com/docs?q=one&next=two#section';
    expect(JSON.parse(getLinkContext('Example docs', { url }))).toEqual({
      preventDefaultContextMenuItems: true,
      openCodeLinkText: 'Example docs',
      webviewSection: 'openCodeExternalLink',
      openCodeLinkUrl: url,
    });
  });

  it('offers whole-text Copy for session links without an external or file target', () => {
    expect(JSON.parse(getLinkContext('Permission request states'))).toEqual({
      preventDefaultContextMenuItems: true,
      openCodeLinkText: 'Permission request states',
      webviewSection: 'openCodeLink',
    });
  });
});
