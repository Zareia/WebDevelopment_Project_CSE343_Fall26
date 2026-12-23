import express from 'express';
import mongoose from 'mongoose';

const app = express();
app.use(express.json());

// Schema
const itemSchema = new mongoose.Schema({
  _id: String, // e.g., "post_101"
  upvotes: { type: Number, default: 0, min: 0 },
});

const Item = mongoose.model('Item', itemSchema);

// Atomic increment endpoint
app.post('/api/items/:id/upvote', async (req, res) => {
  try {
    const updatedItem = await Item.findByIdAndUpdate(
      req.params.id,
      { $inc: { upvotes: 1 } }, // Atomic +1 in database
      {
        new: true,    // Return the updated document
        upsert: true, // Create the document if it doesn't exist yet
      }
    );

    res.status(200).json({
      id: updatedItem._id,
      upvotes: updatedItem.upvotes,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to increment upvote' });
  }
});

mongoose.connect(process.env.MONGO_URI).then(() => {
  app.listen(3000, () => console.log('Server running on port 3000'));
});