import { describe, expect, it, vi } from 'vitest';
import {
  notifyTwitchChannelLinksChanged, onTwitchChannelLinksChanged, twitchChannelLinkChangedSince, twitchChannelLinksGeneration,
} from './twitchChannelLinkEvents';

describe('twitch channel link events', () => {
  it('calls each registered listener', () => {
    const listener = vi.fn();
    onTwitchChannelLinksChanged(listener);
    notifyTwitchChannelLinksChanged('a');
    expect(listener).toHaveBeenCalledOnce();
  });

  it('reports a change only for the user written, and only since the point asked about', () => {
    const before = twitchChannelLinksGeneration();
    notifyTwitchChannelLinksChanged('b');
    expect(twitchChannelLinkChangedSince('b', before)).toBe(true);
    expect(twitchChannelLinkChangedSince('c', before)).toBe(false);
    expect(twitchChannelLinkChangedSince('b', twitchChannelLinksGeneration())).toBe(false);
  });
});
