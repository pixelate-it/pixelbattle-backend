package models

type Game struct {
    ID       int64  `bson:"_id" json:"id"`
    Name     string `bson:"name" json:"name"`
    Cooldown int32  `bson:"cooldown" json:"cooldown"`
    Ended    bool   `bson:"ended" json:"ended"`
    Height   int32  `bson:"height" json:"height"`
    Width    int32  `bson:"width" json:"width"`
}