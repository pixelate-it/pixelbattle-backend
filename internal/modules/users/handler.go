package users

import (
    "strconv"

    "github.com/gofiber/fiber/v3"
)

func (h *Handler) GetByID(c fiber.Ctx) error {
    idStr := c.Params("id")

    id, err := strconv.ParseInt(idStr, 10, 64)
    if err != nil {
        return c.Status(400).JSON(fiber.Map{
            "error": "invalid user id",
        })
    }

    user, err := h.service.GetByID(c.Context(), id)
    if err != nil {
        return c.Status(500).JSON(fiber.Map{
            "error": err.Error(),
        })
    }

    if user == nil {
        return c.Status(404).JSON(fiber.Map{
            "error": "user not found",
        })
    }

    return c.JSON(user)
}