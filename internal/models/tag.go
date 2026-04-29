package models

type Tag struct {
    ID      int64  `bson:"_id" json:"id"`
    Name    string `bson:"name" json:"name"`
    Creator int64  `bson:"creator" json:"creator"`
}