package service

import (
	"github.com/pixelate-it/pixelbattle-backend/internal/config"
	"github.com/pixelate-it/pixelbattle-backend/internal/repository"
)

type Container struct {
	Canvas	*CanvasService
}

func NewContainer(repo *repository.Repository, cfg *config.Config) *Container {
	return &Container{
		Canvas: NewCanvasService(repo, cfg.Game.Width, cfg.Game.Height),
	}
}