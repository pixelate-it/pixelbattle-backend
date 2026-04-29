package repository

import (
	"github.com/coocood/freecache"
	"go.mongodb.org/mongo-driver/mongo"
)

type Repository struct {
	Db			*mongo.Database

	Bans		*mongo.Collection
	Games		*mongo.Collection
	Pixels		*mongo.Collection
	Sessions	*mongo.Collection
	Tags		*mongo.Collection
	Users		*mongo.Collection

	Cache		*freecache.Cache
}

func New(db *mongo.Database, cacheSizeMB int) *Repository {
	cache := freecache.NewCache(cacheSizeMB * 1024 * 1024)

	return &Repository{
		Db:     	db,
		Bans:		db.Collection("bans"),
		Games:		db.Collection("games"),
		Pixels: 	db.Collection("pixels"),
		Sessions:	db.Collection("sessions"),
		Tags:		db.Collection("tags"),
		Users:  	db.Collection("users"),
		Cache:  	cache,
	}
}