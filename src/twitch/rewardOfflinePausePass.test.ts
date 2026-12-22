import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  listOfflinePauseOptedOutRewardIds: vi.fn(),
  listBotPausedRewardIds: vi.fn(),
  getRewardOfflinePauseRow: vi.fn(),
  deleteRewardOfflinePauseRow: vi.fn(),
}));
vi.mock('../db', () => db);
const tokens = vi.hoisted(() => ({ getValidToken: vi.fn() }));
vi.mock('./twitchUserTokens', () => tokens);
const api = vi.hoisted(() => ({ getCustomRewards: vi.fn(), updateCustomReward: vi.fn() }));
vi.mock('./twitchRewardsApi', () => api);

import { pauseRewards } from './rewardOfflinePausePass';

const STREAMER = { id: 7, twitch_user_id: 'tw7' } as never;
let current = true;

beforeEach(() => {
  vi.clearAllMocks();
  current = true;
  tokens.getValidToken.mockResolvedValue('tok');
  db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set(['a']));
  db.listBotPausedRewardIds.mockResolvedValue(['a']);
  db.getRewardOfflinePauseRow.mockResolvedValue({ pausedByBot: true, optedOut: true });
  api.getCustomRewards.mockResolvedValue([{ id: 'a', is_enabled: true, is_paused: true }]);
});

describe('pauseRewards, superseded while settling opt-outs', () => {
  it('changes nothing when superseded during the reward list', async () => {
    api.getCustomRewards.mockImplementation(async () => { current = false; return []; });
    await expect(pauseRewards(STREAMER, () => current, vi.fn())).resolves.toBe(false);
    expect(api.updateCustomReward).not.toHaveBeenCalled();
    expect(db.deleteRewardOfflinePauseRow).not.toHaveBeenCalled();
  });

  it('sends no unpause when superseded while the token is fetched for it', async () => {
    tokens.getValidToken.mockResolvedValueOnce('tok').mockImplementationOnce(async () => { current = false; return 'tok'; });
    await expect(pauseRewards(STREAMER, () => current, vi.fn())).resolves.toBe(false);
    expect(api.updateCustomReward).not.toHaveBeenCalled();
  });
});
