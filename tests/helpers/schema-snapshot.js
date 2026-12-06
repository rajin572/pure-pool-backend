export const schemaSnapshot = (models) =>
  Object.fromEntries(
    Object.entries(models).map(([name, model]) => [
      name,
      {
        collection: model.collection.name,
        fields: JSON.parse(
          JSON.stringify(model.schema.obj, (key, value) =>
            typeof value === 'function' ? { typeName: value.name } : value,
          ),
        ),
        indexes: model.schema.indexes(),
        timestamps: model.schema.options.timestamps,
        versionKey: model.schema.options.versionKey,
      },
    ]),
  );
