// Builds the payload pushed to a streamer's alerts browser source, shared by real EventSub
// alerts, the "Send Test Alert" preview and advanced commands.
import type { AlertConfig } from '../../db';
import { fillTemplate } from '../../shared/textTemplate';
import type { AlertPayload } from './twitchEventSubRuntime';

/** The saved settings an alert is built from. */
export interface AlertAppearance {
  messageTemplate: string;
  imageFilename: string | null;
  soundFilename: string | null;
  durationMs: number;
  textAnimation: AlertPayload['textAnimation'];
}

/**
 * Builds the overlay URL for an uploaded alert asset (served by `GET /alerts/assets/:streamerId/:filename`).
 * @param streamerId - DB row ID of the owning streamer.
 * @param filename - The stored asset filename, or null if none is configured.
 * @returns The asset URL, or null when there is no asset.
 */
export function alertAssetUrl(streamerId: number, filename: string | null): string | null {
  return filename ? `/alerts/assets/${streamerId}/${filename}` : null;
}

/**
 * Reads the appearance settings out of a streamer's alert config row.
 * @param config - The stored alert config for one event type.
 * @returns The settings in the shape {@link buildAlertPayload} takes.
 */
export function alertConfigAppearance(config: AlertConfig): AlertAppearance {
  return {
    messageTemplate: config.message_template,
    imageFilename: config.image_filename,
    soundFilename: config.sound_filename,
    durationMs: config.duration_ms,
    textAnimation: config.text_animation,
  };
}

/**
 * Fills an alert's message template and resolves its asset URLs.
 * @param type - Which kind of alert this is.
 * @param streamerId - DB row ID of the streamer who owns the assets.
 * @param appearance - The saved message template, assets, duration and animation.
 * @param vars - Values for the template's `{placeholder}`s.
 * @param unknownPlaceholder - What an unrecognised placeholder becomes: `'keep'` leaves it in the
 *   message (event alerts and their preview, so a typo shows), `'empty'` blanks it (advanced
 *   commands).
 * @returns The payload for the alerts overlay.
 */
export function buildAlertPayload(
  type: AlertPayload['type'],
  streamerId: number,
  appearance: AlertAppearance,
  vars: Record<string, string>,
  unknownPlaceholder: 'keep' | 'empty',
): AlertPayload {
  return {
    type,
    message: fillTemplate(appearance.messageTemplate, vars, unknownPlaceholder),
    imageUrl: alertAssetUrl(streamerId, appearance.imageFilename),
    soundUrl: alertAssetUrl(streamerId, appearance.soundFilename),
    durationMs: appearance.durationMs,
    textAnimation: appearance.textAnimation,
  };
}
