package users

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
		collection: db.Collection("users"),
	}
}

func (r *Repository) FindByID(ctx context.Context, id int64) (*User, error) {
	var user User

	err := r.collection.FindOne(ctx, bson.M{"_id": id}).Decode(&user)
	if err != nil {
		return nil, err
	}

	return &user, nil
}

func (r *Repository) FindByUsername(ctx context.Context, username string) (*User, error) {
	var user User

	err := r.collection.FindOne(ctx, bson.M{"username": username}).Decode(&user)
	if err != nil {
		return nil, err
	}

	return &user, nil
}

func (r *Repository) Update(ctx context.Context, user *User) error {
	_, err := r.collection.UpdateByID(ctx, user.ID, bson.M{
		"$set": user,
	})

	return err
}