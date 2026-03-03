import { v4 as uuidv4 } from "uuid";

export const generateToken = (date: number | null = null) =>
    uuidv4().replace(/-/g, "");

/*export const generateConnectionId = (length = 12) => {
    const chars =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    return Array.from(
        { length },
        () => chars[Math.floor(Math.random() * chars.length)]
    ).join("");
};*/
