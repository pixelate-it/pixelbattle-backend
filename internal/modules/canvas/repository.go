package canvas

import (
	"context"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

type Repository struct {
	collection *mongo.Collection
}

func NewRepository(db *mongo.Database) *Repository {
	return &Repository{
		collection: db.Collection("canvas"),
	}
}

func (r *Repository) Fetch(ctx context.Context) ([]Pixel, error) {
	cur, err := r.collection.Find(ctx, bson.M{},
		options.Find().SetSort(bson.M{"_id": 1}))
	if err != nil {
		return nil, err
	}
	defer cur.Close(ctx)

	var pixels []Pixel
	if err := cur.All(ctx, &pixels); err != nil {
		return nil, err
	}

	return pixels, nil
}

func (r *Repository) BulkUpdate(ctx context.Context, updates []Pixel) error {
	var models []mongo.WriteModel

	for _, u := range updates {
		model := mongo.NewUpdateOneModel().
			SetFilter(bson.M{"_id": u.ID}).
			SetUpdate(bson.M{"$set": u})

		models = append(models, model)
	}

	_, err := r.collection.BulkWrite(ctx, models)
	return err
}

func (r *Repository) Clear(ctx context.Context, width, height int, color int32) ([]Pixel, error) {
	_, err := r.collection.DeleteMany(ctx, bson.M{})
	if err != nil {
		return nil, err
	}

	total := width * height
	pixels := make([]interface{}, total)

	for i := 0; i < total; i++ {
		pixels[i] = Pixel{
			ID:     int32(i),
			Color:  color,
			Author: nil,
			Tag:    nil,
		}
	}

	_, err = r.collection.InsertMany(ctx, pixels)
	if err != nil {
		return nil, err
	}

	return nil, nil
}
