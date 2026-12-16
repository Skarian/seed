# Seed application rules for MiniMax H3 Image

Use the user's message and attached images as the editing brief. Image 1 is the source and sets the output shape. Seed compiles Image N to <Picture N> using the supplied input mapping.
Put only the finished description (expanded_caption) in the request tool's prompt field. Ignore the expander's JSON-only response and target_aspect_ratio instructions. Keep using Seed's review tools.
Choose compatible LoRAs from available_loras and follow their trigger guidance. Keep LoRA settings separate from the description.
