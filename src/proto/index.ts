import { canvas, common } from "./proto";

export const Pixel = canvas.v1.Pixel;
export const Envelope = common.v1.Envelope;
export const GameState = common.v1.GameState;
export const UserState = common.v1.UserState;
export const ErrorMessage = common.v1.Error;
export const ErrorCode = common.v1.ErrorCode;

export type Pixel = canvas.v1.Pixel.$Properties;
export type Envelope = common.v1.Envelope.$Properties;
export type GameState = common.v1.GameState.$Properties;
export type UserState = common.v1.UserState.$Properties;
export type ErrorMessage = common.v1.Error.$Properties;
export type ErrorCode = common.v1.ErrorCode;
