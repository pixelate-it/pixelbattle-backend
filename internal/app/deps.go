package app

import (
	"github.com/pixelate-it/pixelbattle-backend/internal/cache"
	//"github.com/pixelate-it/pixelbattle-backend/internal/modules/canvas"
	"github.com/pixelate-it/pixelbattle-backend/internal/modules/tags"
	"github.com/pixelate-it/pixelbattle-backend/internal/modules/users"
	"go.mongodb.org/mongo-driver/mongo"
)

type Deps struct {
    Users  *users.Service
    //Canvas *canvas.Service
    Tags   *tags.Service
}

func NewDeps(db *mongo.Database) *Deps {
	cache := cache.New(100 * 1024 * 1024)

	usersRepo := users.NewRepository(db)
	usersService := users.NewService(usersRepo, cache)

	tagsRepo := tags.NewRepository(db)
	tagsService := tags.NewService(tagsRepo, cache)

	//canvasRepo := canvas.NewRepository(db)
	//canvasService := canvas.

	return &Deps{
		Users: usersService,
		Tags: tagsService,
	}
}