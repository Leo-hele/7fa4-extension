for (let i=1; i<=50; i++){
	var formData = new FormData();
	formData.append("language", "cpp17");
	formData.append("code", "void main(){}");

	$.ajax({
		url: "/problem/73558/submit?contest_id=&limit=true",
		type: "POST",
		data: formData,
		processData: false,   // 必须：不让 jQuery 处理数据
		contentType: false,   // 必须：让浏览器自动设置 multipart boundary
		success: function(res) {
		},
		error: function(xhr) {
			console.log("提交失败", xhr.responseText);
		}
	});
}