import { common, molten, pixelbattle } from "./proto";

// common.v1

export const Envelope = common.v1.Envelope;
export const Pixel = common.v1.Pixel;
export const Fill = common.v1.Fill;
export const Batch = common.v1.Batch;
export const GameState = common.v1.GameState;
export const Canvas = common.v1.Canvas;
export const UserState = common.v1.UserState;
export const ModeState = common.v1.ModeState;
export const InfectionState = common.v1.InfectionState;
export const InflationState = common.v1.InflationState;
export const ErrorMessage = common.v1.Error;
export const ErrorCode = common.v1.ErrorCode;
export const GameStatus = common.v1.GameStatus;

export type Envelope = common.v1.Envelope.$Properties;
export type Pixel = common.v1.Pixel.$Properties;
export type Fill = common.v1.Fill.$Properties;
export type Batch = common.v1.Batch.$Properties;
export type GameState = common.v1.GameState.$Properties;
export type Canvas = common.v1.Canvas.$Properties;
export type UserState = common.v1.UserState.$Properties;
export type ModeState = common.v1.ModeState.$Properties;
export type InfectionState = common.v1.InfectionState.$Properties;
export type InflationState = common.v1.InflationState.$Properties;
export type ErrorMessage = common.v1.Error.$Properties;
export type ErrorCode = common.v1.ErrorCode;
export type GameStatus = common.v1.GameStatus;

// molten.ore

export const RecordingChunk = molten.ore.RecordingChunk;
export const Header = molten.ore.Header;
export const Keyframe = molten.ore.Keyframe;
export const Delta = molten.ore.Delta;
export const Footer = molten.ore.Footer;
export const PixelData = molten.ore.PixelData;

export type RecordingChunk = molten.ore.RecordingChunk.$Properties;
export type Header = molten.ore.Header.$Properties;
export type Keyframe = molten.ore.Keyframe.$Properties;
export type Delta = molten.ore.Delta.$Properties;
export type Footer = molten.ore.Footer.$Properties;
export type PixelData = molten.ore.PixelData.$Properties;

/* pixelbattle.recover - ours, not the format's. A snapshot beside a recording
 * is a cache belonging to the canvas module's restart path; molten never reads
 * one. The schema lives with its only user, in modules/canvas/recover.proto. */

export const RecoverChunk = pixelbattle.recover.RecoverChunk;
export const RecoverPoint = pixelbattle.recover.RecoverPoint;

export type RecoverChunk = pixelbattle.recover.RecoverChunk.$Properties;
export type RecoverPoint = pixelbattle.recover.RecoverPoint.$Properties;
export type SnapshotPixel = pixelbattle.recover.SnapshotPixel.$Properties;
