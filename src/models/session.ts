import { Schema, model } from "mongoose";
import { snowflake } from "@utils";

export interface MongoSession {
    _id: bigint;
    token: string;
    userId: bigint;
    ua: string | null;
    ip: string | null;
    lastUsed: Date;
    createdAt: Date;
}

const sessionSchema = new Schema<MongoSession>(
    {
        _id: {
            type: Schema.Types.BigInt,
            required: true,
            default: () => snowflake.generate()
        },
        token: {
            type: Schema.Types.String,
            required: true,
            unique: true,
            index: true
        },
        userId: {
            type: Schema.Types.BigInt,
            required: true,
            index: true,
            ref: "User"
        },
        ua: { type: String, default: null },
        ip: { type: Schema.Types.String, default: null },
        lastUsed: {
            type: Schema.Types.Date,
            required: true,
            default: Date.now,
            index: { expires: "30d" }
        },
        createdAt: {
            type: Schema.Types.Date,
            required: true,
            default: Date.now
        }
    },
    {
        versionKey: false
    }
);

export const Session = model<MongoSession>("Session", sessionSchema);
