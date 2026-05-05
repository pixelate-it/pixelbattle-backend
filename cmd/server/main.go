package main

import (
	_ "embed"
	"fmt"
	"log"

	"github.com/goccy/go-json"
	"github.com/gofiber/fiber/v3"
	"github.com/pixelate-it/pixelbattle-backend/internal/config"
	"github.com/pixelate-it/pixelbattle-backend/internal/database"
)

//go:embed hello.txt
var hello string

func main() {
	fmt.Println(hello)
	fmt.Println("    by Pixelate It! - mirdukkkkk\n")

	cfg := config.Load()

	db, err := database.NewMongo(cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("Failed to connect to DB: %v", err)
	}

	app := fiber.New(fiber.Config{
		JSONEncoder:   json.Marshal,
		JSONDecoder:   json.Unmarshal,
		StrictRouting: false,
	})

	log.Fatal(app.Listen(":"+cfg.Port, fiber.ListenConfig{DisableStartupMessage: false}))
}
