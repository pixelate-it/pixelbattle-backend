package rest

import (
	"image"
	"image/png"

	"github.com/gofiber/fiber/v3"
	"github.com/pixelate-it/pixelbattle-backend/internal/service"
)

func registerCanvas(router fiber.Router, cs *service.CanvasService) {
	router.Get(".png", func(ctx fiber.Ctx) error {
		raw := cs.GetRawColors()

		img := image.NewNRGBA(image.Rect(0,0, cs.Width, cs.Height))
		for i := 0; i < len(raw)/3; i++ {
			img.Pix[i*4] = raw[i*3]
			img.Pix[i*4+1] = raw[i*3+1]
			img.Pix[i*4+2] = raw[i*3+2]
			img.Pix[i*4+3] = 255
		}

		ctx.Set("Content-Type", "image/png")
		return png.Encode(ctx.Response().BodyWriter(), img)
	})
}