import { Snowflake } from "@shared";
import { config } from "@core/config";

export const snowflake = new Snowflake(config.workerId);
