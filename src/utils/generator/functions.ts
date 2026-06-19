import { randomBytes } from "crypto";
import { config } from "@core/config";

export const generateToken = () =>
    randomBytes(config.security.tokenEntropyBytes).toString("hex");

/*export const generateConnectionId = (length = 12) => {
    const chars =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    return Array.from(
        { length },
        () => chars[Math.floor(Math.random() * chars.length)]
    ).join("");
};*/
