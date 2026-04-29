package main

import (
	"context"
	_ "embed"
	"fmt"
	"log"

	"github.com/goccy/go-json"
	"github.com/gofiber/fiber/v3"

	"github.com/pixelate-it/pixelbattle-backend/internal/bootstrap"
	"github.com/pixelate-it/pixelbattle-backend/internal/config"
	"github.com/pixelate-it/pixelbattle-backend/internal/repository"
	"github.com/pixelate-it/pixelbattle-backend/internal/service"
	"github.com/pixelate-it/pixelbattle-backend/internal/transport/rest"
)

//go:embed hello.txt
var hello string

func main() {
	fmt.Println(hello)
	fmt.Println("    by Pixelate It! - mirdukkkkk\n")

	cfg := config.Load()

	db, err := bootstrap.ConnectDB(cfg.DatabaseURL)
	if err != nil {
        log.Fatalf("Failed to connect to DB: %v", err)
    }

	repo := repository.New(db, 256)
	services := service.NewContainer(repo, cfg)

	if err := services.Canvas.Init(context.Background()); err != nil {
        log.Fatalf("Failed to init canvas: %v", err)
    }

	services.Canvas.StartSync(cfg.SyncTime)
	
	app := fiber.New(fiber.Config{
		JSONEncoder: json.Marshal,
		JSONDecoder: json.Unmarshal,
		StrictRouting: false,
	})

	bootstrap.SetupMiddlewares(app, cfg)
	rest.RegisterRoutes(app, repo ,services)

	log.Fatal(app.Listen(":" + cfg.Port, fiber.ListenConfig{DisableStartupMessage: false}))
}