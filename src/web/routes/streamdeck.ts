import { Router } from 'express';
import sfxRouter from './streamdeckSfx';
import voiceRouter from './streamdeckVoice';
import advancedCommandsRouter from './streamdeckAdvancedCommands';
import sharedVideosRouter from './streamdeckSharedVideos';
import raffleRouter from './streamdeckRaffle';
import clipRouter from './streamdeckClip';

const router = Router();
router.use(sfxRouter);
router.use(voiceRouter);
router.use(advancedCommandsRouter);
router.use(sharedVideosRouter);
router.use(raffleRouter);
router.use(clipRouter);

export default router;
