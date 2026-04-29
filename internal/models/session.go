package models

import "time"

type Session struct {
    ID        int64     `bson:"_id" json:"id"`
    Token     string    `bson:"token" json:"token"`
    UserID    int64     `bson:"userId" json:"userId"`
    UA        *string   `bson:"ua" json:"ua"`
    IP        *string   `bson:"ip" json:"ip"`
    LastUsed  time.Time `bson:"lastUsed" json:"lastUsed"`
    CreatedAt time.Time `bson:"createdAt" json:"createdAt"`
}