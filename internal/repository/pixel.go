package repository

import (
	"context"
	"github.com/pixelate-it/pixelbattle-backend/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

func (r *Repository) FetchAllPixels(ctx context.Context) ([]models.Pixel, error) {
	cursor, err := r.Pixels.Find(ctx, bson.M{}, options.Find().SetSort(bson.M{"_id": 1}))
	if err != nil {
		return nil, err
	}
	var results []models.Pixel
	err = cursor.All(ctx, &results)
	return results, err
}

func (r *Repository) BulkUpdatePixels(ctx context.Context, updates []models.Pixel) error {
	if len(updates) == 0 {
		return nil
	}

	modelsList := make([]mongo.WriteModel, len(updates))
	for i, up := range updates {
		modelsList[i] = mongo.NewUpdateOneModel().
			SetFilter(bson.M{"_id": up.ID}).
			SetUpdate(bson.M{"$set": bson.M{
				"color":  up.Color,
				"author": up.Author,
				"tag":    up.Tag,
			}}).
			SetUpsert(true)
	}

	_, err := r.Pixels.BulkWrite(ctx, modelsList)
	return err
}