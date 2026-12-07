import { describe, it, expect } from 'vitest';
import { REQUIRED_BROADCASTER_SCOPES, SCOPE_LABELS, TWITCH_OAUTH_SCOPE, missingScopes, describeMissingScopes } from './twitchScopes';

describe('twitchScopes', () => {
  it('builds the authorize scope string from the required list', () => {
    expect(TWITCH_OAUTH_SCOPE.split(' ')).toEqual([...REQUIRED_BROADCASTER_SCOPES]);
    expect(TWITCH_OAUTH_SCOPE).toContain('clips:edit');
  });

  it('has a label for every required scope', () => {
    for (const scope of REQUIRED_BROADCASTER_SCOPES) expect(SCOPE_LABELS[scope]).toBeTruthy();
  });

  it('reports nothing missing for unknown scopes, so an unvalidated token never prompts a reconnect', () => {
    expect(missingScopes(null)).toEqual([]);
  });

  it('reports nothing missing when every required scope is granted, ignoring extras', () => {
    expect(missingScopes([...REQUIRED_BROADCASTER_SCOPES, 'user:read:email'])).toEqual([]);
  });

  it('reports every required scope missing for an empty grant', () => {
    expect(missingScopes([])).toEqual([...REQUIRED_BROADCASTER_SCOPES]);
  });

  it('reports only the missing scope', () => {
    const granted = REQUIRED_BROADCASTER_SCOPES.filter((s) => s !== 'clips:edit');
    expect(missingScopes(granted)).toEqual(['clips:edit']);
  });

  it('describes missing scopes by what they switch off', () => {
    expect(describeMissingScopes(['clips:edit'])).toEqual(['the !clip command']);
    expect(describeMissingScopes([])).toEqual([]);
  });
});
