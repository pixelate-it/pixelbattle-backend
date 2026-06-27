import { common, record } from "./proto";

// common.v1

export const Envelope = common.v1.Envelope;
export const Pixel = common.v1.Pixel;
export const GameState = common.v1.GameState;
export const Canvas = common.v1.Canvas;
export const UserState = common.v1.UserState;
export const ErrorMessage = common.v1.Error;
export const ErrorCode = common.v1.ErrorCode;

export type Envelope = common.v1.Envelope.$Properties;
export type Pixel = common.v1.Pixel.$Properties;
export type GameState = common.v1.GameState.$Properties;
export type Canvas = common.v1.Canvas.$Properties;
export type UserState = common.v1.UserState.$Properties;
export type ErrorMessage = common.v1.Error.$Properties;
export type ErrorCode = common.v1.ErrorCode;

// record.v1

export const RecordingChunk = record.v1.RecordingChunk;
export const Header = record.v1.Header;
export const Resize = record.v1.Resize;
export const Keyframe = record.v1.Keyframe;
export const Delta = record.v1.Delta;
export const PixelData = record.v1.PixelData;

export type RecordingChunk = record.v1.RecordingChunk.$Properties;
export type Header = record.v1.Header.$Properties;
export type Resize = record.v1.Resize.$Properties;
export type Keyframe = record.v1.Keyframe.$Properties;
export type Delta = record.v1.Delta.$Properties;
export type PixelData = record.v1.PixelData.$Properties;
