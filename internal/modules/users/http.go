package users

import "github.com/gofiber/fiber/v3"

type Handler struct {
    service *Service
}

func RegisterRoutes(r fiber.Router, service *Service) {
    h := &Handler{service: service}

    r.Get("/:id", h.GetByID)
}