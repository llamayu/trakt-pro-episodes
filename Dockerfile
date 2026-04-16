# Use the official lightweight Node.js image
FROM node:18-alpine

# Install fontconfig and basic fallback font
RUN apk add --no-cache fontconfig ttf-dejavu

# Set the working directory inside the container
WORKDIR /usr/src/app

# Copy package files and install dependencies
COPY package*.json ./
RUN npm install

# Copy your specific font file and refresh font cache
# (Ensure SF-Pro-Display-Medium.ttf is present in this directory)
COPY SF-Pro-Display-Medium.ttf /usr/share/fonts/
RUN fc-cache -f -v

# Copy the rest of the application code
COPY . .

# Expose the port the app runs on
EXPOSE 8000

# Command to run the application
CMD ["npm", "start"]
