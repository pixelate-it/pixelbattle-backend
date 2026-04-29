package rest

import (
	"github.com/gofiber/fiber/v3"
	"github.com/pixelate-it/pixelbattle-backend/internal/repository"
	"github.com/pixelate-it/pixelbattle-backend/internal/service"
)

func RegisterRoutes(app *fiber.App, repo *repository.Repository, container *service.Container) {
	registerCanvas(app.Group("/pixels"), container.Canvas)
}