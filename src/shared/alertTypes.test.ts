import { describe, it, expect } from 'vitest';
import { ALERT_EVENT_TYPES, ALERT_TYPES, TWITCH_ALERT_EVENT_TYPES } from './alertTypes';

describe('ALERT_TYPES', () => {
  it('only uses placeholders it has a sample value for in each default message', () => {
    for (const type of ALERT_EVENT_TYPES) {
      const { defaultMessage, sampleVars } = ALERT_TYPES[type];
      for (const [, key] of defaultMessage.matchAll(/\{(\w+)\}/g)) {
        expect(Object.keys(sampleVars), `${type}: {${key}}`).toContain(key);
      }
    }
  });

  it('lists the types marked as coming from Twitch', () => {
    expect(TWITCH_ALERT_EVENT_TYPES).toEqual(ALERT_EVENT_TYPES.filter((type) => ALERT_TYPES[type].fromTwitch));
  });
});
