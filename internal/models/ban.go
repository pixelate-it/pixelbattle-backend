package models

import "time"

type Ban struct {
    ID        int64      `bson:"_id" json:"id"`
    Moderator int64      `bson:"moderator" json:"moderator"`
    Player    int64      `bson:"player" json:"player"`
    Reason    *string    `bson:"reason,omitempty" json:"reason"`
    Until     *time.Time `bson:"until,omitempty" json:"until"`
}