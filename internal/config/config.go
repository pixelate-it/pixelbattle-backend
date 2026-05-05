package config

import (
	"os"
	"time"

	"github.com/joho/godotenv"
)

type Config struct {
	Port        string
	DatabaseURL string
	FrontendURL string
	SyncTime    time.Duration

	Discord DiscordConfig

	JWT  JWTConfig
	Game GameConfig
}

type DiscordConfig struct {
	Token   string
	ID      string
	Secret  string
	GuildID string
}

type JWTConfig struct {
	Secret string
}

type GameConfig struct {
	Name     string
	Cooldown int32
	Ended    bool
	Width    int
	Height   int
}

func Load() *Config {
	godotenv.Load()

	return &Config{
		Port:        getEnv("LISTEN_PORT", "8080"),
		DatabaseURL: os.Getenv("DATABASE"),
		FrontendURL: os.Getenv("FRONTEND_URL"),
		SyncTime:    15 * time.Second,
		JWT: JWTConfig{
			Secret: os.Getenv("JWT_SECRET"),
		},
		Game: GameConfig{
			Name:     "Pixelate It!",
			Width:    160,
			Height:   80,
			Cooldown: 1000,
		},
	}
}

func getEnv(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return fallback
}
