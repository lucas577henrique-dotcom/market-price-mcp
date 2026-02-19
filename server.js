import express from "express";

const app = express();

app.use(express.json());

app.post("/mcp", async (req, res) => {

const { items } = req.body;

const fake = items.map(item => ({
item,
continente: (Math.random()*5+1).toFixed(2),
auchan: (Math.random()*5+1).toFixed(2),
pingodoce: (Math.random()*5+1).toFixed(2),
}));

res.json({
success:true,
data:fake
});

});

app.get("/", (req,res)=>{
res.send("MCP running");
});

app.listen(8080,()=>{
console.log("server running");
});
