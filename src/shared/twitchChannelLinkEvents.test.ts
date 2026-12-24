import { describe, expect, it, vi } from 'vitest';
import { notifyTwitchChannelLinksChanged, onTwitchChannelLinksChanged } from './twitchChannelLinkEvents';

describe('twitch channel link events', () => {
  it('calls each registered listener', () => {
    const listener = vi.fn();
    onTwitchChannelLinksChanged(listener);
    notifyTwitchChannelLinksChanged();
    expect(listener).toHaveBeenCalledOnce();
  });
});
