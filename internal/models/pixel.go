package models

type Pixel struct {
    ID     int32  `bson:"_id" json:"id"`
    Author *int64 `bson:"author" json:"author"`
    Tag    *int64 `bson:"tag" json:"tag"`
    Color  int32  `bson:"color" json:"color"`
}

type PixelMetadata struct {
	Author *int64 `json:"author"`
	Tag    *int64 `json:"tag"`
}