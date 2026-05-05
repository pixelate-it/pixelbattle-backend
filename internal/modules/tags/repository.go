package tags

import (
	"context"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
)

type Repository struct {
	collection *mongo.Collection
}

func NewRepository(db *mongo.Database) *Repository {
	return &Repository{
		collection: db.Collection("tags"),
	}
}

func (r *Repository) FindByID(ctx context.Context, id int64) (*Tag, error) {
	var tag Tag

	err := r.collection.FindOne(ctx, bson.M{"_id": id}).Decode(&tag)
	if err != nil {
		return nil, err
	}

	return &tag, nil
}

func (r *Repository) Update(ctx context.Context, tag *Tag) error {
	_, err := r.collection.UpdateByID(ctx, tag.ID, bson.M{
		"$set": tag,
	})

	return err
}