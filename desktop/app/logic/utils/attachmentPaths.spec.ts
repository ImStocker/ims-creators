import { describe, expect, it } from 'vitest';

import { isSamePath, normalizePath, projectRelativePath } from './attachmentPaths';

describe('normalizePath', () => {
  it('converts backslashes to forward slashes', () => {
    expect(normalizePath('C:\\Projects\\my-game')).toBe('C:/Projects/my-game');
  });

  it('drops trailing slashes but keeps a bare root', () => {
    expect(normalizePath('/home/user/proj/')).toBe('/home/user/proj');
    expect(normalizePath('C:\\Projects\\proj\\')).toBe('C:/Projects/proj');
    expect(normalizePath('/')).toBe('/');
  });

  it('leaves posix paths untouched', () => {
    expect(normalizePath('/home/user/proj/attachments/img.png')).toBe(
      '/home/user/proj/attachments/img.png',
    );
  });
});

describe('projectRelativePath', () => {
  it('returns the /-separated relative path for a file inside the project', () => {
    expect(
      projectRelativePath('/home/user/proj', '/home/user/proj/attachments/img.png'),
    ).toBe('attachments/img.png');
  });

  it('handles windows separators on both sides', () => {
    expect(
      projectRelativePath(
        'C:\\Projects\\my-game',
        'C:\\Projects\\my-game\\attachments\\img.png',
      ),
    ).toBe('attachments/img.png');
  });

  it('tolerates a trailing slash on the project root', () => {
    expect(
      projectRelativePath(
        'C:\\Projects\\my-game\\',
        'C:\\Projects\\my-game\\attachments\\img.png',
      ),
    ).toBe('attachments/img.png');
    expect(
      projectRelativePath('/home/user/proj/', '/home/user/proj/attachments/img.png'),
    ).toBe('attachments/img.png');
  });

  it('keeps nested folders in the relative path', () => {
    expect(
      projectRelativePath('/home/user/proj', '/home/user/proj/workspace/sub/img.png'),
    ).toBe('workspace/sub/img.png');
  });

  it('returns null for files outside the project', () => {
    expect(projectRelativePath('/home/user/proj', '/home/user/other/img.png')).toBe(
      null,
    );
    // A sibling folder must not match a mere prefix of the root.
    expect(projectRelativePath('/home/user/proj', '/home/user/proj2/img.png')).toBe(
      null,
    );
    expect(
      projectRelativePath('C:\\Projects\\my-game', 'D:\\Downloads\\img.png'),
    ).toBe(null);
  });

  it('returns null for the project root itself and for unknown paths', () => {
    expect(projectRelativePath('/home/user/proj', '/home/user/proj')).toBe(null);
    expect(projectRelativePath('/home/user/proj', '')).toBe(null);
    expect(projectRelativePath('', '/home/user/proj/img.png')).toBe(null);
  });

  it.runIf(process.platform === 'win32')(
    'ignores letter case on windows',
    () => {
      expect(
        projectRelativePath(
          'C:\\Projects\\my-game',
          'c:\\projects\\my-game\\attachments\\img.png',
        ),
      ).toBe('attachments/img.png');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'keeps letter case significant off windows',
    () => {
      expect(
        projectRelativePath('/home/user/Proj', '/home/user/proj/img.png'),
      ).toBe(null);
    },
  );
});

describe('isSamePath', () => {
  it('matches the same path written with different separators', () => {
    expect(
      isSamePath(
        'C:/Projects/my-game/attachments/img.png',
        'C:\\Projects\\my-game\\attachments\\img.png',
      ),
    ).toBe(true);
  });

  it('matches a trailing slash difference', () => {
    expect(isSamePath('/home/user/proj/', '/home/user/proj')).toBe(true);
  });

  it('rejects different paths and empty values', () => {
    expect(isSamePath('/home/user/proj/a.png', '/home/user/proj/b.png')).toBe(false);
    expect(isSamePath('', '/home/user/proj/a.png')).toBe(false);
    expect(isSamePath('/home/user/proj/a.png', '')).toBe(false);
  });

  it.runIf(process.platform === 'win32')('ignores letter case on windows', () => {
    expect(
      isSamePath('C:/Proj/attachments/img.png', 'c:/proj/attachments/img.png'),
    ).toBe(true);
  });
});
